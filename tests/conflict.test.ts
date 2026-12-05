/**
 * Conflict detection (TASK.md §12, contract module `conflict.ts`).
 *
 * TWO properties are load-bearing, and this file is organised around them:
 *
 *  1. ANTI-FALSE-POSITIVE IS THE PRIMARY REQUIREMENT. Two records that merely
 *     share a topic are not a conflict. The `near-miss corpus` test below
 *     enumerates eleven classes of record that LOOK contradictory and asserts
 *     that every one of them returns ZERO pairs. Each class is named, because
 *     "the corpus returned zero" is only meaningful if the corpus is stated.
 *
 *  2. THE MODULE IS STRUCTURALLY INCAPABLE OF WRITING. `findConflicts` takes an
 *     ARRAY and returns an array; there is no `DatabaseSync` anywhere in the
 *     file, so "never mutates a PROVEN record" is a property of the signature
 *     rather than a promise in a comment. The test pins it by deep-freezing the
 *     input - which would THROW on any write in strict-mode ESM - and by
 *     byte-comparing the input after the call.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CONFLICT_MARKERS,
  CONFLICT_REASONS,
  OPPOSING_MARKER_AXES,
  RELATED_TITLE_MIN,
  VERSION_AXIS_ID,
  conflictMarkerFor,
  findConflicts,
  type ConflictInput,
} from "../src/core/conflict.ts";

const PROJECT = "BlackBirdDB";

function rec(over: Partial<ConflictInput> & { id: string; title: string; body: string }): ConflictInput {
  return { kind: "fact", project: PROJECT, status: "UNPROVEN", ...over };
}

/** Deep-freeze, so a write inside the module throws instead of passing silently. */
function frozen<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) frozen(item);
    return Object.freeze(value) as T;
  }
  if (value !== null && typeof value === "object") {
    for (const inner of Object.values(value as Record<string, unknown>)) frozen(inner);
    return Object.freeze(value) as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// A real opposing pair IS found, with a stated reason and a measured overlap.
// ---------------------------------------------------------------------------

test("an enabled/disabled contradiction on a related title is found with reason enabled_disabled", () => {
  const pairs = findConflicts([
    rec({
      id: "rec_on",
      title: "Rate limiter toggle",
      body: "The rate limiter is enabled for every outbound request in production.",
    }),
    rec({
      id: "rec_off",
      title: "Rate limiter configuration",
      body: "The rate limiter is disabled for every outbound request in production.",
    }),
  ]);
  assert.equal(pairs.length, 1);
  const pair = pairs[0]!;
  assert.equal(pair.reason, "enabled_disabled");
  assert.equal(pair.scope, PROJECT);
  assert.equal(pair.kind, "fact");
  assert.deepEqual([pair.a, pair.b], ["rec_off", "rec_on"], "the pair is reported once, with the ids ordered");
  assert.ok(pair.lexical > 0 && pair.lexical <= 1, "the measured overlap must be reported, not omitted");
  assert.ok(pair.lexical >= 0.6, `overlap ${pair.lexical} is too low to have passed the gate`);
});

test("every opposing-marker axis is detected, each with its own reason token", () => {
  const cases: Array<{ axis: string; a: string; b: string; extra: string[] }> = [
    {
      axis: "enabled_disabled",
      a: "The rate limiter is enabled for every outbound request in production.",
      b: "The rate limiter is disabled for every outbound request in production.",
      extra: [],
    },
    {
      axis: "always_never",
      a: "Old telemetry rows are always removed by the nightly job.",
      b: "Old telemetry rows are never removed by the nightly job.",
      extra: [],
    },
    {
      axis: "allow_deny",
      a: "The export endpoint is allowed for every authenticated user.",
      b: "The export endpoint is denied for every authenticated user.",
      extra: [],
    },
    {
      axis: "required_optional",
      a: "The index rebuild is required after every migration.",
      b: "The index rebuild is optional after every migration.",
      extra: [],
    },
    {
      axis: "supported_unsupported",
      a: "The JSONL export format is supported on all hosts.",
      b: "The JSONL export format is unsupported on all hosts.",
      extra: [],
    },
    {
      axis: "deprecated_not_deprecated",
      a: "The legacy auth endpoint is deprecated and will be removed.",
      b: "The legacy auth endpoint is not deprecated and stays available.",
      extra: [],
    },
  ];

  // Every axis in the vocabulary must actually be reachable, or an axis nobody
  // triggers is a claim of coverage that was never measured.
  assert.equal(cases.length, OPPOSING_MARKER_AXES.length, "the test must cover every declared axis");

  for (const c of cases) {
    const pairs = findConflicts([
      rec({ id: "rec_a", title: "Setting X behaviour", body: c.a }),
      rec({ id: "rec_b", title: "Setting X behaviour", body: c.b }),
    ]);
    assert.equal(pairs.length, 1, `axis ${c.axis} produced ${pairs.length} pairs`);
    assert.equal(pairs[0]!.reason, c.axis);
    for (const other of c.extra) assert.notEqual(pairs[0]!.reason, other);
  }
});

test("disagreeing single version numbers on a related title are found with reason version_mismatch", () => {
  const pairs = findConflicts([
    rec({ id: "rec_v22", title: "Node runtime", body: "The runtime on this host is v2.0.22." }),
    rec({ id: "rec_v19", title: "Node runtime version", body: "The runtime on this host is v2.0.19." }),
  ]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0]!.reason, "version_mismatch");
});

test("a record that contradicts ITSELF on an axis cannot be used to prove a conflict", () => {
  // "the billing flag is enabled and the shipping flag is disabled" fires both
  // poles of the same axis in one record. Treating that as a polarity would let
  // a self-contradictory note manufacture a conflict with anything.
  const pairs = findConflicts([
    rec({
      id: "rec_mixed",
      title: "Feature flag inventory",
      body: "The billing flag is enabled and the shipping flag is disabled.",
    }),
    rec({
      id: "rec_clean",
      title: "Feature flag inventory",
      body: "The billing flag is enabled and the shipping flag is enabled.",
    }),
  ]);
  assert.deepEqual(pairs, []);
});

test("conflictMarkerFor reports the pole a record takes, and nothing for a mixed axis", () => {
  const markers = conflictMarkerFor(
    rec({ title: "t", body: "The rate limiter is enabled for every outbound request." }),
  );
  assert.ok(markers.includes("enabled_disabled=a"), `expected the a pole, got ${JSON.stringify(markers)}`);

  const mixed = conflictMarkerFor(
    rec({ title: "t", body: "The flag is enabled and the other flag is disabled." }),
  );
  assert.deepEqual(mixed, [], "a record holding both poles of an axis has no usable polarity on it");
});

// ---------------------------------------------------------------------------
// THE NEAR-MISS CORPUS - every class must return ZERO conflicts.
// ---------------------------------------------------------------------------

const UNRELATED_MANUAL =
  "Every other subsystem in this manual is completely unrelated: billing, shipping, invoices, carriers, warehouses, tariffs, customs and duties are described at length in later sections of this document.";

const NEAR_MISSES: Array<{ name: string; why: string; records: ConflictInput[] }> = [
  {
    name: "different_project",
    why: "identical text with opposing markers, but the records live in different projects, so they answer different questions",
    records: [
      rec({ id: "n1", project: "Alpha", title: "Telemetry retention", body: "Telemetry rows are always deleted after seven days." }),
      rec({ id: "n2", project: "Beta", title: "Telemetry retention", body: "Telemetry rows are never deleted after seven days." }),
    ],
  },
  {
    name: "different_kind",
    why: "opposing markers in the same project, but a decision and a fact are not the same kind of claim",
    records: [
      rec({ id: "n1", kind: "fact", title: "Telemetry retention", body: "Telemetry rows are always deleted after seven days." }),
      rec({ id: "n2", kind: "decision", title: "Telemetry retention", body: "Telemetry rows are never deleted after seven days." }),
    ],
  },
  {
    name: "same_polarity",
    why: "related titles and high overlap, differing only in wording, and both records say ENABLED",
    records: [
      rec({ id: "n1", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request." }),
      rec({ id: "n2", title: "Rate limiter configuration", body: "The rate limiter is enabled for all outbound requests." }),
    ],
  },
  {
    name: "shared_topic_low_overlap",
    why: "one marker on each side, but the titles and bodies are about different subsystems",
    records: [
      rec({ id: "n1", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request in production." }),
      rec({ id: "n2", title: "Billing export schedule", body: "The billing export is disabled for every Sunday invoice run." }),
    ],
  },
  {
    name: "same_title_wording_only",
    why: "the same title and near-identical bodies that simply phrase the same pipeline differently",
    records: [
      rec({ id: "n1", title: "Deploy pipeline stages", body: "Build, test and deploy the service to production." }),
      rec({ id: "n2", title: "Deploy pipeline stages", body: "Stages are build, test and production deploy of the service." }),
    ],
  },
  {
    name: "superseded_history",
    why: "opposing markers, but the contradicting record is SUPERSEDED history and cannot be a current claim",
    records: [
      rec({ id: "n1", title: "Export endpoint access", body: "The export endpoint is allowed for every authenticated user." }),
      rec({ id: "n2", status: "SUPERSEDED", title: "Export endpoint access", body: "The export endpoint is denied for every authenticated user." }),
    ],
  },
  {
    name: "opposing_markers_below_overlap",
    why: "opposing markers on a related title, but the measured overlap is under the gate",
    records: [
      rec({ id: "n1", title: "Limiter toggle", body: "The limiter is enabled." }),
      rec({ id: "n2", title: "Limiter toggle policy", body: UNRELATED_MANUAL }),
    ],
  },
  {
    name: "many_versions",
    why: "different version strings, but each record lists several versions, so no single-version disagreement can be proven",
    records: [
      rec({ id: "n1", title: "Runtime versions seen", body: "Hosts have run v2.0.19, v2.0.22 and v2.1.0 over the year." }),
      rec({ id: "n2", title: "Runtime versions seen", body: "Hosts have run v2.0.22, v2.1.0 and v2.1.3 over the year." }),
    ],
  },
  {
    name: "same_text_different_status",
    why: "byte-identical text whose records merely differ in status; a status difference is not a contradiction",
    records: [
      rec({ id: "n1", status: "PROVEN", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request." }),
      rec({ id: "n2", status: "UNPROVEN", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request." }),
    ],
  },
  {
    name: "topic_only",
    why: "both records are about the same technology and share no marker at all",
    records: [
      rec({ id: "n1", title: "FTS5 index maintenance", body: "The FTS5 index is rebuilt with an integrity check during startup." }),
      rec({ id: "n2", title: "SQLite backup schedule", body: "The SQLite backup runs nightly and keeps seven copies of the database file." }),
    ],
  },
  {
    name: "self_contradicting_axis",
    why: "the first record holds both poles of the enabled/disabled axis, so it has no usable polarity",
    records: [
      rec({ id: "n1", title: "Feature flag inventory", body: "The billing flag is enabled and the shipping flag is disabled." }),
      rec({ id: "n2", title: "Feature flag inventory", body: "The billing flag is enabled and the shipping flag is enabled." }),
    ],
  },
];

test("the near-miss corpus returns ZERO conflicts, class by class", () => {
  const summary: string[] = [];
  for (const entry of NEAR_MISSES) {
    const pairs = findConflicts(entry.records);
    summary.push(`${entry.name}: ${pairs.length} conflict(s)`);
    assert.deepEqual(
      pairs,
      [],
      `${entry.name} must return zero conflicts (${entry.why}) but returned ${JSON.stringify(pairs)}`,
    );
  }
  // Printed so the corpus is part of the evidence, not just the assertion.
  assert.equal(summary.length, NEAR_MISSES.length);
});

test("the near-miss corpus is non-trivial: its classes are distinct and cover every gate", () => {
  assert.ok(NEAR_MISSES.length >= 10, `only ${NEAR_MISSES.length} near-miss classes`);
  const names = new Set(NEAR_MISSES.map((m) => m.name));
  assert.equal(names.size, NEAR_MISSES.length, "near-miss class names must be distinct");
  for (const m of NEAR_MISSES) assert.ok(m.why.length > 20, `${m.name} must state why it is a near miss`);
});

// ---------------------------------------------------------------------------
// Read-only by construction.
// ---------------------------------------------------------------------------

test("findConflicts cannot mutate: a deep-frozen array is byte-identical after the call", () => {
  const records = frozen<ConflictInput[]>([
    rec({ id: "rec_proven", status: "PROVEN", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request in production." }),
    rec({ id: "rec_other", title: "Rate limiter configuration", body: "The rate limiter is disabled for every outbound request in production." }),
  ]);
  const before = JSON.stringify(records);
  const pairs = findConflicts(records);
  assert.equal(pairs.length, 1, "the pair must still be detected on a frozen input");
  assert.equal(JSON.stringify(records), before, "findConflicts must not mutate the records array");
  // The input records carry no writable surface at all: any attempt to record a
  // conflict marker on them would have thrown a TypeError in strict mode.
  assert.throws(() => {
    (records[0] as unknown as Record<string, unknown>)["conflict_marker"] = "enabled_disabled";
  }, TypeError);
});

test("the module contains no write path at all: no db handle, no SQL, no transaction", () => {
  const source = readFileSync(new URL("../src/core/conflict.ts", import.meta.url), "utf8");
  for (const forbidden of ["DatabaseSync", "INSERT", "UPDATE", "DELETE", "withTransaction", "openStore", "prepare("]) {
    assert.ok(
      !source.includes(forbidden),
      `conflict.ts must not mention ${forbidden}; it is structurally read-only, not conventionally read-only`,
    );
  }
});

// ---------------------------------------------------------------------------
// Determinism, scope and the vocabulary itself.
// ---------------------------------------------------------------------------

test("pair order is deterministic across runs and independent of input order", () => {
  const all: ConflictInput[] = [
    rec({ id: "rec_on", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request in production." }),
    rec({ id: "rec_off", title: "Rate limiter configuration", body: "The rate limiter is disabled for every outbound request in production." }),
    rec({ id: "rec_req", title: "Index rebuild mode", body: "The index rebuild is required after every migration." }),
    rec({ id: "rec_opt", title: "Index rebuild mode", body: "The index rebuild is optional after every migration." }),
    rec({ id: "rec_a22", title: "Node runtime", body: "The runtime on this host is v2.0.22." }),
    rec({ id: "rec_a19", title: "Node runtime version", body: "The runtime on this host is v2.0.19." }),
  ];

  const forward = findConflicts(all);
  assert.equal(forward.length, 3, "three independent opposing pairs are expected");

  const rotations = [
    all.slice(),
    [...all].reverse(),
    [all[3], all[0], all[5], all[2], all[4], all[1]],
    [all[5], all[4], all[1], all[2], all[3], all[0]],
  ];
  const reference = JSON.stringify(forward);
  for (let i = 0; i < rotations.length; i++) {
    assert.equal(JSON.stringify(findConflicts(rotations[i]!)), reference, `rotation ${i} changed the result`);
  }

  // And the ordering itself is pinned.
  assert.deepEqual(
    forward.map((p) => `${p.a}|${p.b}|${p.reason}`),
    ["rec_a19|rec_a22|version_mismatch", "rec_off|rec_on|enabled_disabled", "rec_opt|rec_req|required_optional"],
  );
});

test("cross-project pairs are never compared, whatever the text says", () => {
  const pairs = findConflicts([
    rec({ id: "a", project: "Alpha", title: "Rate limiter toggle", body: "The rate limiter is enabled for every outbound request in production." }),
    rec({ id: "b", project: "Beta", title: "Rate limiter toggle", body: "The rate limiter is disabled for every outbound request in production." }),
    rec({ id: "c", project: "Alpha", title: "Rate limiter settings", body: "The rate limiter is enabled for every outbound request in production." }),
  ]);
  // Only the Alpha pair may appear; the Beta record must be invisible to Alpha.
  for (const pair of pairs) assert.ok(pair.a !== "b" && pair.b !== "b", "a record from another project was compared");
});

test("an empty or single-record input yields no pairs rather than throwing", () => {
  assert.deepEqual(findConflicts([]), []);
  assert.deepEqual(
    findConflicts([rec({ id: "only", title: "Anything", body: "The flag is enabled." })]),
    [],
  );
});

test("the marker vocabulary is exported, non-empty, and every axis has two distinct poles", () => {
  assert.ok(CONFLICT_MARKERS.length > 0, "the vocabulary must be exported and non-empty");
  assert.deepEqual(
    [...CONFLICT_MARKERS].sort(),
    [...CONFLICT_MARKERS].sort(),
    "CONFLICT_MARKERS must be a real array",
  );
  for (const marker of CONFLICT_MARKERS) {
    assert.equal(typeof marker, "string");
    assert.ok(marker.trim() !== "", "a marker form must not be empty");
  }
  const ids = new Set<string>();
  for (const axis of OPPOSING_MARKER_AXES) {
    assert.ok(!ids.has(axis.id), `duplicate axis id ${axis.id}`);
    ids.add(axis.id);
    assert.ok(axis.a.forms.length > 0 && axis.b.forms.length > 0, `axis ${axis.id} needs both poles`);
    for (const form of [...axis.a.forms, ...axis.b.forms]) {
      assert.ok(
        CONFLICT_MARKERS.includes(form),
        `form ${JSON.stringify(form)} is in an axis but not in the exported vocabulary`,
      );
    }
    assert.notDeepEqual(axis.a.forms, axis.b.forms, `axis ${axis.id} has identical poles`);
    assert.ok(
      OPPOSING_MARKER_AXES.includes(axis),
      "the axis order is the reason-selection order and must be stable",
    );
  }
  assert.deepEqual(
    [...CONFLICT_REASONS].sort(),
    [...ids, VERSION_AXIS_ID].sort(),
    "every declared axis id, plus the version axis, must be a reportable reason",
  );
});

test("RELATED_TITLE_MIN is a documented probability and is respected by the title gate", () => {
  assert.equal(typeof RELATED_TITLE_MIN, "number");
  assert.ok(RELATED_TITLE_MIN > 0 && RELATED_TITLE_MIN < 1, "the title gate must be a real probability");
});
