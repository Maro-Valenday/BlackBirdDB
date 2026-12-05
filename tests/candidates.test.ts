/**
 * Snapshot -> knowledge candidates (TASK.md §13, contract module `candidates.ts`).
 *
 * The single hard rule of this module is TASK.md §13's last line:
 * "Автоматическая promotion в PROVEN запрещена" - automatic promotion to PROVEN
 * is FORBIDDEN. Everything else here is subordinate to keeping that true, so it
 * is pinned three ways:
 *
 *  1. RUNTIME - every stored candidate reads UNPROVEN, and it still reads
 *     UNPROVEN after `promoteCandidates` has run. Promotion is recorded by the
 *     `promoted_record_id` POINTER, never by flipping a status.
 *  2. STRUCTURE - `promoteCandidates`'s UPDATE clause does not mention `status`,
 *     and no exported function accepts a `status` parameter, so there is no
 *     argument a caller could pass to smuggle a PROVEN through.
 *  3. SOURCE - every occurrence of the token `PROVEN` in candidates.ts is either
 *     inside `UNPROVEN` or inside a comment. A bare PROVEN on an executable line
 *     would fail the test.
 *
 * The second property is the one that makes the first honest: the empty-list
 * case is the COMMON case, because the v1 plugin always emits `[]` for
 * `completed`, `in_progress` and `decisions` (src/plugin/index.ts:730-735).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BlackBirdError, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { createSnapshot, type SnapshotDocument } from "../src/core/snapshot.ts";
import { saveRecord } from "../src/core/records.ts";
import {
  CANDIDATE_REASONS,
  CANDIDATE_STATUS,
  FIELD_NAME_NOISE,
  MIN_CANDIDATE_CHARS,
  extractCandidates,
  listCandidates,
  promoteCandidates,
  saveCandidates,
  type CandidateDraft,
} from "../src/core/candidates.ts";

const PROJECT = "BlackBirdDB";
const NOW = new Date("2026-10-04T00:00:00.000Z");

function doc(over: Partial<SnapshotDocument> = {}): SnapshotDocument {
  return {
    objective: "Ship the 2.0 write-side intelligence",
    current_state: "R3b modules are being written",
    completed: [],
    in_progress: [],
    blocked: [],
    decisions: [],
    evidence: [],
    important_files: [],
    next_action: "Wire the three modules into memory_save",
    timestamp: "2026-10-04T00:00:00.000Z",
    project: PROJECT,
    session_id: "ses_test",
    ...over,
  };
}

interface Fixture {
  dir: string;
  store: Store;
  /** A REAL snapshot row, so the source_snapshot foreign key can be satisfied. */
  snapshotId: string;
  cleanup(): void;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): Fixture {
  const base = portableBase();
  const dir = mkdtempSync(join(base, `bbdb-candidates-${label}-`));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  // All TWELVE fields are supplied, because SPEC.md A4 makes a missing field a
  // rejection rather than a default. The three judgement lists are empty here
  // for the same reason the v1 plugin leaves them empty.
  const created = createSnapshot(
    store.db,
    {
      objective: "Provide the foreign-key parent for candidate rows",
      current_state: "a snapshot record exists so source_snapshot resolves",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [],
      important_files: [],
      next_action: "write candidates against it",
    },
    { now: NOW, project: PROJECT },
  );
  const api: Fixture = {
    dir,
    store,
    snapshotId: created.id,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => api.cleanup());
  return api;
}

/** `fx` of the test currently running; node:test runs one file sequentially. */
let fx: Fixture;
const use = (t: { after: (fn: () => void) => void }, label: string): Fixture => (fx = fixture(t, label));

function rowsIn(table: string): Array<Record<string, unknown>> {
  return fx.store.db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
}

function count(table: string): number {
  return Number((fx.store.db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c);
}

// ---------------------------------------------------------------------------
// Extraction from each of the four deterministic sources.
// ---------------------------------------------------------------------------

test("a decision is extracted with reason snapshot_decisions", () => {
  const drafts = extractCandidates(doc({ decisions: ["Auth tokens expire after 30 days"] }));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.claim, "Auth tokens expire after 30 days");
  assert.equal(drafts[0]!.reason, "snapshot_decisions");
  assert.equal(drafts[0]!.status, CANDIDATE_STATUS);
});

test("a completed item is extracted with reason snapshot_completed", () => {
  const drafts = extractCandidates(doc({ completed: ["The compaction job was rewritten"] }));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.reason, "snapshot_completed");
});

test("a blocker is extracted with reason snapshot_blocked", () => {
  const drafts = extractCandidates(doc({ blocked: ["The live database file is locked by the host"] }));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.reason, "snapshot_blocked");
});

test("an evidence claim is extracted with reason snapshot_evidence_claim and keeps its evidence as a reference", () => {
  const drafts = extractCandidates(
    doc({
      evidence: [
        { claim: "260 tests pass with zero failures", status: "PROVEN", evidence: "node --test: pass 260 fail 0", at: "2026-10-04T00:00:00.000Z" },
      ],
    }),
  );
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.reason, "snapshot_evidence_claim");
  assert.equal(drafts[0]!.evidence_ref, "node --test: pass 260 fail 0");
});

test("every extraction reason comes from the four declared snapshot fields", () => {
  assert.deepEqual([...CANDIDATE_REASONS].sort(), [
    "snapshot_blocked",
    "snapshot_completed",
    "snapshot_decisions",
    "snapshot_evidence_claim",
  ]);
});

// ---------------------------------------------------------------------------
// The COMMON real case: the v1 plugin's empty lists.
// ---------------------------------------------------------------------------

test("the v1 plugin's document - empty completed/in_progress/decisions - produces ZERO candidates", () => {
  // src/plugin/index.ts emits exactly this shape for every session: the three
  // judgement lists are empty because the v2 event stream cannot derive them.
  const drafts = extractCandidates(doc());
  assert.deepEqual(drafts, []);
});

test("empty lists mixed with real entries produce only the real entries", () => {
  const drafts = extractCandidates(doc({ decisions: ["Retries use exponential backoff"], completed: [], blocked: [] }));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.reason, "snapshot_decisions");
});

test("extraction is pure: the input document is byte-identical after the call", () => {
  const snapshot = doc({ decisions: ["Retries use exponential backoff"], evidence: [] });
  const before = JSON.stringify(snapshot);
  extractCandidates(snapshot);
  assert.equal(JSON.stringify(snapshot), before);
});

// ---------------------------------------------------------------------------
// Noise is skipped, not stored.
// ---------------------------------------------------------------------------

test("noise strings are skipped: empty, whitespace-only, too short, and field-name restatements", () => {
  const drafts = extractCandidates(
    doc({
      decisions: ["", "   ", "\t\n", "ok", "ship it"],
      // These five are all >= MIN_CANDIDATE_CHARS, so ONLY the field-name rule
      // can drop them. That is what makes that rule load-bearing.
      completed: ["current state", "important files", "in progress", "next action", "session id"],
      blocked: ["blocked", "evidence", "decisions", "completed", "timestamp", "objective", "project"],
      evidence: [{ claim: "   ", status: "UNPROVEN", evidence: "", at: "2026-10-04T00:00:00.000Z" }],
    }),
  );
  assert.deepEqual(drafts, [], `noise leaked into the candidates: ${JSON.stringify(drafts)}`);
});

test("the field-name rule is reachable, not shadowed by the length rule", () => {
  // If every field name were shorter than the minimum, the field-name check
  // could never fire and would be dead code. These five clear the length gate.
  const reachable = ["current state", "important files", "in progress", "next action", "session id"];
  for (const name of reachable) {
    assert.ok(
      Array.from(name).length >= MIN_CANDIDATE_CHARS,
      `${name} is shorter than the minimum, so it is dropped by length and does not exercise the field-name rule`,
    );
    assert.ok(FIELD_NAME_NOISE.includes(name), `${name} is not in FIELD_NAME_NOISE`);
  }
});

test("the noise rules are documented constants, and the minimum is measured in code points", () => {
  assert.equal(typeof MIN_CANDIDATE_CHARS, "number");
  assert.ok(MIN_CANDIDATE_CHARS >= 8, "a minimum under 8 admits punctuation and single words");
  for (const name of FIELD_NAME_NOISE) {
    assert.equal(typeof name, "string");
    assert.ok(name.trim() !== "");
  }
  // A Cyrillic claim is measured in code points, not UTF-16 units, so a
  // multi-byte claim is not penalised for its alphabet.
  const drafts = extractCandidates(doc({ decisions: ["Сроки хранения логов равны семи дням"] }));
  assert.equal(drafts.length, 1);
});

test("the same claim repeated inside one snapshot is stored once", () => {
  const drafts = extractCandidates(
    doc({
      decisions: ["Retries use exponential backoff"],
      completed: ["retries  USE   exponential backoff"],
      blocked: ["Retries use exponential backoff"],
    }),
  );
  assert.equal(drafts.length, 1, "normalised duplicates inside one extraction must collapse");
  // The first source in the fixed order wins, so the reason is deterministic.
  assert.equal(drafts[0]!.reason, "snapshot_decisions");
});

// ---------------------------------------------------------------------------
// NEVER PROVEN.
// ---------------------------------------------------------------------------

test("every extracted candidate is UNPROVEN", () => {
  const drafts = extractCandidates(
    doc({
      decisions: ["Retries use exponential backoff"],
      completed: ["The compaction job was rewritten"],
      blocked: ["The live database file is locked"],
      evidence: [{ claim: "The suite is green", status: "PROVEN", evidence: "run output", at: "2026-10-04T00:00:00.000Z" }],
    }),
  );
  assert.equal(drafts.length, 4);
  for (const draft of drafts) assert.equal(draft.status, "UNPROVEN");
  // Even the candidate whose SOURCE entry was marked PROVEN stays UNPROVEN: a
  // snapshot's self-assessment is not a promotion path.
});

test("no code path in candidates.ts can set a candidate status to PROVEN", () => {
  const source = readFileSync(new URL("../src/core/candidates.ts", import.meta.url), "utf8");
  const lines = source.split("\n");
  const bare: string[] = [];
  lines.forEach((line, index) => {
    if (!line.includes("PROVEN")) return;
    if (line.includes("UNPROVEN")) return;
    if (/^\s*(\*|\/\/|\/\*)/.test(line)) return; // a comment explaining the ban
    bare.push(`candidates.ts:${index + 1}: ${line.trim()}`);
  });
  assert.deepEqual(bare, [], `bare PROVEN on an executable line:\n${bare.join("\n")}`);

  // Structural: no exported function may ACCEPT a status, so no caller can
  // supply one.
  for (const match of source.matchAll(/export function\s+(\w+)\s*\(([^)]*)\)/g)) {
    assert.ok(
      !/\bstatus\b/.test(match[2] ?? ""),
      `exported function ${match[1]} accepts a status parameter, which is a promotion path`,
    );
  }

  // Structural: no UPDATE clause may name status, so promotion cannot be
  // recorded by writing the column.
  for (const match of source.matchAll(/SET\s+([^\n]*)/gi)) {
    assert.ok(
      !/\bstatus\b/i.test(match[1] ?? ""),
      `an UPDATE clause assigns status: ${(match[1] ?? "").trim()}`,
    );
  }

  assert.equal(CANDIDATE_STATUS, "UNPROVEN");
});

test("stored candidates read UNPROVEN, and stay UNPROVEN after promotion", (t) => {
  use(t, "never-proven");
  const drafts = extractCandidates(doc({ decisions: ["Retries use exponential backoff"] }));
  saveCandidates(fx.store.db, drafts, { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });

  const stored = listCandidates(fx.store.db, PROJECT);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.status, "UNPROVEN");

  const record = saveRecord(fx.store.db, {
    title: "Retries use exponential backoff",
    body: "Retries use exponential backoff, capped at five attempts.",
    kind: "fact",
    project: PROJECT,
  });
  const promoted = promoteCandidates(fx.store.db, record.record);
  assert.deepEqual(promoted.promoted, [stored[0]!.id]);

  const after = listCandidates(fx.store.db, PROJECT);
  assert.equal(after[0]!.status, "UNPROVEN", "promotion must not touch the candidate's own status");
  assert.equal(after[0]!.promoted_record_id, record.record.id);
});

// ---------------------------------------------------------------------------
// Persistence, idempotency, and the honest null.
// ---------------------------------------------------------------------------

test("saveCandidates persists the drafts against the real table", (t) => {
  use(t, "persist");
  const drafts = extractCandidates(
    doc({ decisions: ["Retries use exponential backoff"], blocked: ["The live database file is locked"] }),
  );
  const result = saveCandidates(fx.store.db, drafts, { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
  assert.equal(result.inserted.length, 2);
  assert.equal(result.skipped, 0);

  const rows = rowsIn("knowledge_candidates");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!["source_snapshot"], fx.snapshotId);
  assert.equal(rows[0]!["status"], "UNPROVEN");
  assert.equal(rows[0]!["promoted_record_id"], null);
  assert.equal(rows[0]!["created_at"], "2026-10-04T00:00:00.000Z");
});

test("re-saving the same snapshot creates NO duplicate candidate rows", (t) => {
  use(t, "idempotent");
  const build = (): CandidateDraft[] => extractCandidates(doc({ decisions: ["Retries use exponential backoff"] }));
  saveCandidates(fx.store.db, build(), { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
  const afterFirst = count("knowledge_candidates");
  assert.equal(afterFirst, 1);

  for (let i = 0; i < 3; i++) {
    const again = saveCandidates(fx.store.db, build(), { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
    assert.equal(again.inserted.length, 0, "a re-extraction must insert nothing");
    assert.equal(again.skipped, 1);
  }
  assert.equal(count("knowledge_candidates"), afterFirst);
});

test("distinct claims with a common normalized prefix receive distinct ids", (t) => {
  use(t, "common-prefix-ids");
  const base = "Remember benchmark acquisition keeps scope";
  const first: CandidateDraft = {
    claim: `${base} alpha`,
    reason: "snapshot_decisions",
    source_snapshot: null,
    evidence_ref: null,
    status: CANDIDATE_STATUS,
    promoted_record_id: null,
  };
  const second: CandidateDraft = {
    claim: `${base} beta`,
    reason: "snapshot_decisions",
    source_snapshot: null,
    evidence_ref: null,
    status: CANDIDATE_STATUS,
    promoted_record_id: null,
  };

  const firstSave = saveCandidates(fx.store.db, [first], { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
  const secondSave = saveCandidates(fx.store.db, [second], { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });

  assert.equal(firstSave.inserted.length, 1);
  assert.equal(secondSave.inserted.length, 1);
  assert.notEqual(firstSave.inserted[0]!.id, secondSave.inserted[0]!.id);
  assert.equal(count("knowledge_candidates"), 2);
});

test("idempotency is per project: the same claim in another project is a different candidate", (t) => {
  use(t, "idempotency-scope");
  const drafts = extractCandidates(doc({ decisions: ["Retries use exponential backoff"] }));
  saveCandidates(fx.store.db, drafts, { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
  const other = saveCandidates(fx.store.db, drafts, { project: "OtherProject", snapshotId: fx.snapshotId, now: NOW });
  assert.equal(other.inserted.length, 1);
  assert.equal(count("knowledge_candidates"), 2);
});

test("PROJECT ISOLATION: a candidate in project A is never visible to project B", (t) => {
  use(t, "isolation");
  saveCandidates(fx.store.db, extractCandidates(doc({ decisions: ["Retries use exponential backoff"] })), {
    project: PROJECT,
    snapshotId: fx.snapshotId,
    now: NOW,
  });
  assert.equal(listCandidates(fx.store.db, PROJECT).length, 1);
  assert.deepEqual(listCandidates(fx.store.db, "OtherProject"), [], "another project must see nothing");
  assert.deepEqual(listCandidates(fx.store.db, "OpenCode-Global"), []);
});

test("a candidate with no evidence gets evidence_ref null and fabricates nothing", (t) => {
  use(t, "no-evidence");
  const drafts = extractCandidates(doc({ decisions: ["Retries use exponential backoff"] }));
  assert.equal(drafts[0]!.evidence_ref, null);
  saveCandidates(fx.store.db, drafts, { project: PROJECT, snapshotId: fx.snapshotId, now: NOW });
  const row = rowsIn("knowledge_candidates")[0]!;
  assert.equal(row["evidence_ref"], null, "the stored reference must be null, never invented");
});

test("an evidence entry with an empty evidence string also yields a null reference", () => {
  const drafts = extractCandidates(
    doc({ evidence: [{ claim: "The suite is green", status: "UNPROVEN", evidence: "", at: "2026-10-04T00:00:00.000Z" }] }),
  );
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.evidence_ref, null);
});

test("a snapshot id that is not a real record is refused, and nothing is written", (t) => {
  use(t, "fk-guard");
  const drafts = extractCandidates(doc({ decisions: ["Retries use exponential backoff"] }));
  assert.throws(
    () => saveCandidates(fx.store.db, drafts, { project: PROJECT, snapshotId: "rec_does_not_exist", now: NOW }),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal(error.code, "SNAPSHOT_NOT_FOUND");
      return true;
    },
  );
  assert.equal(count("knowledge_candidates"), 0, "the refused save must leave the table untouched");
});

test("promoteCandidates leaves an already-promoted candidate pointing at its first record", (t) => {
  use(t, "promotion-once");
  saveCandidates(fx.store.db, extractCandidates(doc({ decisions: ["Retries use exponential backoff"] })), {
    project: PROJECT,
    snapshotId: fx.snapshotId,
    now: NOW,
  });
  const first = saveRecord(fx.store.db, {
    title: "Retries use exponential backoff",
    body: "Retries use exponential backoff.",
    kind: "fact",
    project: PROJECT,
  });
  const second = saveRecord(fx.store.db, {
    title: "Retries use exponential backoff",
    body: "Retries use exponential backoff with jitter.",
    kind: "fact",
    project: PROJECT,
  });

  assert.deepEqual(promoteCandidates(fx.store.db, first.record).promoted, [listCandidates(fx.store.db, PROJECT)[0]!.id]);
  const later = promoteCandidates(fx.store.db, second.record);
  assert.deepEqual(later.promoted, [], "a second matching save must not repoint the candidate");
  assert.equal(listCandidates(fx.store.db, PROJECT)[0]!.promoted_record_id, first.record.id);
});

test("promotion is scoped: a record in another project promotes nothing", (t) => {
  use(t, "promotion-scope");
  saveCandidates(fx.store.db, extractCandidates(doc({ decisions: ["Retries use exponential backoff"] })), {
    project: PROJECT,
    snapshotId: fx.snapshotId,
    now: NOW,
  });
  const foreign = saveRecord(fx.store.db, {
    title: "Retries use exponential backoff",
    body: "Retries use exponential backoff.",
    kind: "fact",
    project: "OtherProject",
  });
  assert.deepEqual(promoteCandidates(fx.store.db, foreign.record).promoted, []);
  assert.equal(listCandidates(fx.store.db, PROJECT)[0]!.promoted_record_id, null);
});

test("a save that matches nothing promotes nothing rather than failing", (t) => {
  use(t, "promotion-nomatch");
  saveCandidates(fx.store.db, extractCandidates(doc({ decisions: ["Retries use exponential backoff"] })), {
    project: PROJECT,
    snapshotId: fx.snapshotId,
    now: NOW,
  });
  const unrelated = saveRecord(fx.store.db, {
    title: "Kafka retention window",
    body: "The Kafka retention window is seven days.",
    kind: "fact",
    project: PROJECT,
  });
  const result = promoteCandidates(fx.store.db, unrelated.record);
  assert.deepEqual(result.promoted, []);
  assert.ok(result.inspected >= 1);
});
