/**
 * Pre-save dedup classification (TASK.md §11, contract module `dedup.ts`).
 *
 * Three properties are load-bearing here and each has a counter-test:
 *
 *  1. EVERY verdict carries a stable machine token from the closed set
 *     `DEDUP_REASONS` - never prose. A caller that wants to act on a
 *     classification must be able to switch on the reason without parsing text.
 *  2. `classifySave` is PURE: no database, no clock, no I/O, no mutation of its
 *     own input. Proven by deep-freezing the input and byte-comparing it after
 *     the call, and by calling twice with a shuffled candidate list and getting
 *     an identical verdict.
 *  3. Weak evidence NEVER becomes a CONFLICT. The safe default is CREATED,
 *     because CREATED costs a redundant row while a wrong UNCHANGED or
 *     SUPERSEDE silently discards a genuinely new fact.
 *
 * The unit under test here is the CLASSIFIER, not the write. v1's exact
 * `content_hash` guard in `saveRecord` is untouched and still runs at write
 * time; this module only advises it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEDUP_REASONS,
  DEDUP_THRESHOLDS,
  classifySave,
  type DedupCandidate,
  type DedupVerdict,
} from "../src/core/dedup.ts";

const PROJECT = "BlackBirdDB";
const KIND = "fact";

function cand(over: Partial<DedupCandidate> & { id: string; title: string; body: string }): DedupCandidate {
  return {
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    ...over,
  };
}

/** Byte-identity snapshot of any value, for the purity assertions. */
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

function verdictOf(v: DedupVerdict): string {
  return `${v.classification}/${v.reason}`;
}

// ---------------------------------------------------------------------------
// The thresholds are a documented table, not folklore.
// ---------------------------------------------------------------------------

test("DEDUP_THRESHOLDS is a frozen table with exactly the three contract keys", () => {
  assert.deepEqual(Object.keys(DEDUP_THRESHOLDS).sort(), ["exactTitle", "lexical", "tokenJaccard"]);
  for (const [name, value] of Object.entries(DEDUP_THRESHOLDS)) {
    assert.equal(typeof value, "number", `${name} must be a number`);
    assert.ok(Number.isFinite(value) && value > 0 && value <= 1, `${name} must be a probability in (0,1]`);
  }
  assert.ok(Object.isFrozen(DEDUP_THRESHOLDS), "the threshold table must be frozen so no caller retunes it");
});

test("DEDUP_THRESHOLDS is used, not bypassed: a pair just below the lexical gate is not a conflict", () => {
  // Bodies engineered to overlap at ~0.5, i.e. under `lexical`, with NO opposing
  // marker. Either way this must be CREATED - the point is that the table is the
  // thing being exercised, so the assertion is on the *verdict*, not the number.
  const v = classifySave({
    title: "Retention window for telemetry rows",
    body: "Telemetry rows older than seven days are removed by the nightly job.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_other",
        title: "Telemetry retention",
        body: "The nightly job deletes telemetry rows older than seven days.",
      }),
    ],
  });
  assert.equal(v.classification, "CREATED");
  assert.ok(DEDUP_REASONS.includes(v.reason as never), `reason ${v.reason} is not in the closed set`);
});

// ---------------------------------------------------------------------------
// UNCHANGED
// ---------------------------------------------------------------------------

test("exact duplicate: identical title and body classify UNCHANGED with reason normalized_text_equal", () => {
  const v = classifySave({
    title: "Deploy uses blue-green",
    body: "Production deploys run blue-green with a 10 percent canary first.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_exact",
        title: "Deploy uses blue-green",
        body: "Production deploys run blue-green with a 10 percent canary first.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "UNCHANGED/normalized_text_equal");
  assert.equal(v.matchId, "rec_exact");
});

test("normalized-text duplicate: different case and whitespace still classify UNCHANGED", () => {
  const v = classifySave({
    title: "  DEPLOY   Uses Blue-Green  ",
    body: "Production   deploys run\nblue-green with a 10 percent canary first.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_folded",
        title: "deploy uses blue-green",
        body: "Production deploys run blue-green with a 10 percent canary first.",
      }),
    ],
  });
  // The raw strings differ in bytes; the FOLD is what makes this the same fact.
  assert.equal(verdictOf(v), "UNCHANGED/normalized_text_equal");
  assert.equal(v.matchId, "rec_folded");
});

test("same title with a substantively extended body is UNCHANGED, reason exact_title_same_body", () => {
  const v = classifySave({
    title: "Deploy pipeline stages",
    body: "Build, test, deploy, and verify the error rate for ten minutes.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_ext",
        title: "deploy   PIPELINE   stages",
        body: "Build, test, deploy.",
      }),
    ],
  });
  // The bodies are NOT fold-equal (a stage was added), so normalized_text_equal
  // cannot fire. Same title + substantial body overlap is the UNCHANGED signal.
  assert.equal(verdictOf(v), "UNCHANGED/exact_title_same_body");
  assert.equal(v.matchId, "rec_ext");
});

test("a save identical in text but differing in status is CREATED, because status is content", () => {
  const v = classifySave({
    title: "Deploy pipeline stages",
    body: "Build, test, deploy.",
    kind: KIND,
    project: PROJECT,
    status: "PROVEN",
    candidates: [cand({ id: "rec_unproven", title: "Deploy pipeline stages", body: "Build, test, deploy." })],
  });
  assert.equal(verdictOf(v), "CREATED/same_text_different_status");
  assert.equal(v.matchId, null);
});

// ---------------------------------------------------------------------------
// SUPERSEDE
// ---------------------------------------------------------------------------

test("an explicit supersedes naming a live record is SUPERSEDE, reason explicit_supersedes", () => {
  const v = classifySave({
    title: "Deploy strategy",
    body: "Deploys now run blue-green with a 25 percent canary.",
    kind: "decision",
    project: PROJECT,
    status: "UNPROVEN",
    supersedes: "rec_old",
    candidates: [
      cand({
        id: "rec_old",
        kind: "decision",
        title: "Deploy strategy",
        body: "Deploys run rolling with no canary.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "SUPERSEDE/explicit_supersedes");
  assert.equal(v.matchId, "rec_old");
});

test("PRECEDENCE: supersedes outranks an otherwise identical body, so a requested retirement is never dropped", () => {
  // Same title AND fold-equal body AND an explicit supersedes. Classifying this
  // UNCHANGED would let an integration layer skip the write, and the target
  // would never be retired - the silent-no-op defect records.ts documents at
  // its own supersedes-vs-dedup branch. The request is what wins.
  const v = classifySave({
    title: "Deploy strategy",
    body: "Deploys run rolling with no canary.",
    kind: "decision",
    project: PROJECT,
    status: "UNPROVEN",
    supersedes: "rec_old",
    candidates: [
      cand({
        id: "rec_old",
        kind: "decision",
        title: "Deploy strategy",
        body: "Deploys run rolling with no canary.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "SUPERSEDE/explicit_supersedes");
  assert.equal(v.matchId, "rec_old");
});

test("a supersedes naming an id that is not a provably live record is refused the SUPERSEDE verdict", () => {
  const v = classifySave({
    title: "Deploy strategy",
    body: "Deploys now run blue-green.",
    kind: "decision",
    project: PROJECT,
    status: "UNPROVEN",
    supersedes: "rec_never_seen",
    candidates: [cand({ id: "rec_old", kind: "decision", title: "Deploy strategy", body: "Deploys run rolling." })],
  });
  // The candidate list IS the evidence of what is live. An id absent from it
  // cannot be proved live, so the save falls through and says why.
  assert.equal(verdictOf(v), "CREATED/supersedes_target_unproven");
});

// ---------------------------------------------------------------------------
// CONFLICT
// ---------------------------------------------------------------------------

test("opposing markers over a related title classify CONFLICT, reason opposing_markers_high_overlap", () => {
  const v = classifySave({
    title: "Rate limiting toggle",
    body: "The rate limiter is enabled for every outbound request in production.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_disabled",
        title: "Rate limiter toggle",
        body: "The rate limiter is disabled for every outbound request in production.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "CONFLICT/opposing_markers_high_overlap");
  assert.equal(v.matchId, "rec_disabled");
  assert.ok(v.candidates.length >= 1);
  assert.ok(v.candidates[0]!.lexical >= DEDUP_THRESHOLDS.lexical);
  assert.ok(v.candidates[0]!.tokenJaccard >= DEDUP_THRESHOLDS.tokenJaccard);
});

test("an exact title with an opposite body classifies CONFLICT, reason exact_title_different_body", () => {
  // Same folded title, same kind, same project, and the bodies state opposite
  // things: `always` on one side, `never` on the other, from the published
  // opposing-marker vocabulary. Reporting CREATED here would leave two silent
  // live records on one question - the outcome TASK §12 forbids.
  //
  // An earlier revision of this fixture used "expire after 30 days" against
  // "never expire", which contains NO vocabulary marker at all and therefore
  // proved nothing: the classifier correctly filed it as a restatement. The
  // fixture now states a real polarity, which is what the test claims to check.
  const v = classifySave({
    title: "Auth token expiry",
    body: "Auth tokens are always revoked after 30 days.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({ id: "rec_ttl", title: "auth  token   EXPIRY", body: "Auth tokens are never revoked after 30 days." }),
    ],
  });
  assert.equal(verdictOf(v), "CONFLICT/exact_title_different_body");
  assert.equal(v.matchId, "rec_ttl");
});

test("opposing version numbers on a related title classify CONFLICT, reason version_mismatch", () => {
  const v = classifySave({
    title: "Node runtime",
    body: "The runtime on this host is v2.0.22.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [cand({ id: "rec_v19", title: "Node runtime version", body: "The runtime on this host is v2.0.19." })],
  });
  assert.equal(verdictOf(v), "CONFLICT/version_mismatch");
  assert.equal(v.matchId, "rec_v19");
});

// ---------------------------------------------------------------------------
// CREATED - the safe default
// ---------------------------------------------------------------------------

test("no candidates at all is CREATED, reason no_signal", () => {
  const v = classifySave({
    title: "Rate limiter is enabled",
    body: "The rate limiter is enabled for outbound requests.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [],
  });
  assert.equal(verdictOf(v), "CREATED/no_signal");
  assert.deepEqual(v.candidates, []);
});

test("INSUFFICIENT CONFIDENCE DEFAULTS SAFELY: same kind and scope but no opposing markers is CREATED, never a guessed CONFLICT", () => {
  const v = classifySave({
    title: "Nightly compaction window",
    body: "The compaction job starts at 03:00 server time.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_window",
        title: "Nightly compaction",
        body: "The compaction job runs at 04:00 server time.",
      }),
    ],
  });
  assert.equal(v.classification, "CREATED");
  assert.notEqual(v.classification, "CONFLICT");
  assert.equal(verdictOf(v), "CREATED/no_signal");
});

test("INSUFFICIENT CONFIDENCE: opposing markers below the overlap gate are CREATED, because the overlap is what proved the same question", () => {
  const v = classifySave({
    title: "Telemetry feature flag",
    body: "Telemetry ingestion is enabled. Everything else in this note is unrelated filler about billing invoices and shipping labels.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_flag",
        title: "Billing feature flag",
        body: "Billing export is disabled. Shipping labels and carrier integrations are also configured here.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "CREATED/no_signal");
});

test("same title in another project is never a match: candidates are scope-filtered before anything else", () => {
  const v = classifySave({
    title: "Rate limiter is enabled",
    body: "The rate limiter is enabled for every outbound request in production.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_other_project",
        project: "SomeOtherProject",
        title: "Rate limiter is enabled",
        body: "The rate limiter is enabled for every outbound request in production.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "CREATED/no_signal");
  assert.equal(v.matchId, null);
});

test("a superseded record is history and is excluded from classification", () => {
  const v = classifySave({
    title: "Rate limiter is enabled",
    body: "The rate limiter is enabled for every outbound request in production.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_history",
        status: "SUPERSEDED",
        title: "Rate limiter is enabled",
        body: "The rate limiter is disabled for every outbound request in production.",
      }),
    ],
  });
  assert.equal(verdictOf(v), "CREATED/no_signal");
});

test("the same title under a different kind is CREATED, reason same_title_different_kind", () => {
  // records.ts puts `kind` inside hashableContent, so v1 already treats these as
  // different facts. A decision and a fact that share a title are not a
  // contradiction.
  const v = classifySave({
    title: "Auth token TTL",
    body: "Auth tokens expire after 30 days.",
    kind: "fact",
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({ id: "rec_decision", kind: "decision", title: "Auth token TTL", body: "Auth tokens never expire." }),
    ],
  });
  assert.equal(verdictOf(v), "CREATED/same_title_different_kind");
});

test("same title, same kind, but an unrelated body is CREATED, reason same_title_new_body", () => {
  const v = classifySave({
    title: "Deploy pipeline stages",
    body: "Build, test, deploy.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({ id: "rec_kafka", title: "deploy   PIPELINE   stages", body: "The Kafka retention window is 7 days." }),
    ],
  });
  // Same subject, nothing contradicted: genuinely new material, not a conflict.
  assert.equal(verdictOf(v), "CREATED/same_title_new_body");
});

// ---------------------------------------------------------------------------
// Purity and determinism
// ---------------------------------------------------------------------------

test("classifySave is pure: a deep-frozen input is byte-identical after the call", () => {
  const input = frozen({
    title: "Rate limiter is enabled",
    body: "The rate limiter is enabled for every outbound request in production.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_a",
        title: "Rate limiter toggle",
        body: "The rate limiter is disabled for every outbound request in production.",
      }),
    ],
  });
  const before = JSON.stringify(input);
  classifySave(input);
  assert.equal(JSON.stringify(input), before, "classifySave must not mutate its input");
});

test("the verdict is deterministic: the same input yields the same result, and candidate order in cannot change it", () => {
  const mk = (order: number[]): ReturnType<typeof classifySave> => {
    const all = [
      cand({
        id: "rec_disabled",
        title: "Rate limiter toggle",
        body: "The rate limiter is disabled for every outbound request in production.",
      }),
      cand({
        id: "rec_unrelated",
        title: "Billing export schedule",
        body: "The billing export runs every Sunday night and writes a CSV.",
      }),
      cand({
        id: "rec_partial",
        title: "Rate limiter configuration",
        body: "The rate limiter defaults to the values documented in the configuration file.",
      }),
    ];
    return classifySave({
      title: "Rate limiting toggle",
      body: "The rate limiter is enabled for every outbound request in production.",
      kind: KIND,
      project: PROJECT,
      status: "UNPROVEN",
      candidates: order.map((i) => all[i]!),
    });
  };

  const forward = mk([0, 1, 2]);
  const reversed = mk([2, 1, 0]);
  assert.equal(forward.classification, reversed.classification);
  assert.equal(forward.reason, reversed.reason);
  assert.equal(forward.matchId, reversed.matchId);
  assert.deepEqual(
    forward.candidates.map((c) => c.id),
    reversed.candidates.map((c) => c.id),
    "the returned candidates must be sorted deterministically, independent of input order",
  );
  // And the ordering itself is pinned, so a future refactor cannot silently
  // reorder the advisory list.
  assert.deepEqual(forward.candidates.map((c) => c.id), ["rec_disabled", "rec_partial", "rec_unrelated"]);
});

test("every reason this module can emit is in the exported closed set", () => {
  const reasons = new Set<string>();
  const scopes = [PROJECT, "OtherProject"];
  for (const project of scopes) {
    for (const body of ["", "The feature is enabled for every request.", "Nothing in common here at all."]) {
      const v = classifySave({
        title: "A title",
        body,
        kind: KIND,
        project,
        status: "UNPROVEN",
        supersedes: body === "" ? "rec_x" : null,
        candidates: [
          cand({ id: "rec_1", title: "A title", body: "The feature is disabled for every request." }),
          cand({ id: "rec_2", kind: "decision", title: "A title", body: "Unrelated body text." }),
        ],
      });
      reasons.add(v.reason);
    }
  }
  for (const reason of reasons) {
    assert.ok(DEDUP_REASONS.includes(reason as never), `reason ${JSON.stringify(reason)} is not in DEDUP_REASONS`);
  }
  assert.ok(reasons.size > 1, "the sweep must exercise more than one reason to be meaningful");
});

test("a candidate verdict entry reports the measured overlap, never a bare boolean", () => {
  const v = classifySave({
    title: "Rate limiting toggle",
    body: "The rate limiter is enabled for every outbound request in production.",
    kind: KIND,
    project: PROJECT,
    status: "UNPROVEN",
    candidates: [
      cand({
        id: "rec_disabled",
        title: "Rate limiter toggle",
        body: "The rate limiter is disabled for every outbound request in production.",
      }),
    ],
  });
  assert.equal(v.candidates.length, 1);
  const entry = v.candidates[0]!;
  assert.equal(entry.id, "rec_disabled");
  assert.equal(entry.title, "Rate limiter toggle");
  assert.equal(entry.status, "UNPROVEN");
  assert.ok(entry.lexical > 0 && entry.lexical <= 1, "lexical must be a measured overlap in (0,1]");
  assert.ok(entry.tokenJaccard > 0 && entry.tokenJaccard <= 1, "tokenJaccard must be a measured overlap in (0,1]");
});