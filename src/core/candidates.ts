/**
 * Snapshot -> knowledge candidates (TASK.md §13, contract module `candidates.ts`).
 *
 * ---------------------------------------------------------------------------
 * THE ONE HARD RULE
 * ---------------------------------------------------------------------------
 * TASK.md §13 ends with: "Автоматическая promotion в PROVEN запрещена" -
 * automatic promotion to PROVEN is FORBIDDEN. Every design decision below is
 * subordinate to keeping that literally true, so it is enforced three ways
 * rather than promised once:
 *
 *  - RUNTIME. Every extracted draft and every stored row is `UNPROVEN`, and it
 *    is still `UNPROVEN` after `promoteCandidates` has run. A candidate whose
 *    SOURCE entry in the snapshot said PROVEN is still UNPROVEN: a snapshot's
 *    self-assessment is not a promotion path.
 *  - STRUCTURE. `promoteCandidates` records promotion in the
 *    `promoted_record_id` POINTER column and its statement never names
 *    `status`; no exported function accepts a `status` parameter. There is no
 *    argument a caller could pass, and no column a future edit could write.
 *  - SOURCE. The token `PROVEN` appears in this file only inside `UNPROVEN` or
 *    inside a comment explaining the ban. tests/candidates.test.ts walks the
 *    source line by line and fails on a bare `PROVEN` on an executable line.
 *
 * NOTE ON `updated_at`: promotion does change it. That is a bookkeeping column,
 * not a claim about the knowledge: it records WHEN the pointer was set, so an
 * operator can see how long a candidate has been waiting to be confirmed. It is
 * not a status change and it is not a freshness signal for any record.
 */

import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

import { fail, withTransaction } from "./store.ts";
import { getRecord, type StoredRecord } from "./records.ts";
/**
 * TYPE-ONLY, and that is the whole point of this import (R3c-I2, E4).
 *
 * `import type` is erased before the module body runs, so this is NOT a runtime
 * edge. It used to be a VALUE import of two constants, which made
 * `snapshot.ts -> candidates.ts` - the edge `createSnapshot` needs in order to mine
 * candidates for EVERY caller - a guaranteed temporal-dead-zone cycle: whichever of
 * the two modules was entered first, one of them read the other's not-yet-
 * initialised `const`.
 *
 * Nothing here needs a runtime value from snapshot.ts. `SnapshotDocument` and
 * `SnapshotEvidenceItem` appear only in type positions, and the two field-name
 * constants now arrive through `registerSnapshotVocabulary` below, which
 * snapshot.ts calls from its own module body - after its constants exist.
 *
 * The consequence is a ONE-WAY runtime edge: snapshot.ts -> candidates.ts, with
 * candidates.ts importing nothing from snapshot.ts at all.
 */
import type { SnapshotDocument, SnapshotEvidenceItem } from "./snapshot.ts";
import { foldForEquality } from "./conflict.ts";

/**
 * The only status a candidate can ever hold. Named `CANDIDATE_STATUS` and
 * exported as a frozen literal so a caller cannot widen it by assigning.
 */
export const CANDIDATE_STATUS = "UNPROVEN";

/** Which snapshot field a candidate was extracted from. */
export const CANDIDATE_REASONS = Object.freeze([
  "snapshot_decisions",
  "snapshot_completed",
  "snapshot_blocked",
  "snapshot_evidence_claim",
] as const);
export type CandidateReason = (typeof CANDIDATE_REASONS)[number];

/**
 * The shortest claim worth storing, in CODE POINTS.
 *
 * 10 is chosen for a reason that is about the OTHER noise rule, not just about
 * taste: every multi-word field name - "current state", "important files", "in
 * progress", "next action", "session id" - is 10 characters or longer. At a
 * minimum of 16 all of them would be dropped by LENGTH first, and the
 * field-name rule below would be unreachable dead code that no test could ever
 * exercise. At 10 those five names clear the length gate and are caught by the
 * field-name rule instead, so both rules do real work and each is pinned.
 *
 * Below 10 an entry is a word, a label or a fragment ("ok", "ship it"), and
 * storing it would fill the table with rows no reader could act on. Measured in
 * code points so a Cyrillic claim is not penalised for its alphabet.
 */
export const MIN_CANDIDATE_CHARS = 10;

/**
 * Claims that merely restate a snapshot field name. A writer who puts
 * "decisions" in the decisions list has recorded the schema, not a fact, and it
 * must not become a candidate.
 *
 * Derived from the field names, not retyped: `_` is replaced by a space so
 * `next_action` and "next action" are the same noise phrase.
 */
/**
 * Claims that merely restate a snapshot field name. A writer who puts
 * "decisions" in the decisions list has recorded the schema, not a fact, and it
 * must not become a candidate.
 *
 * Derived from the field names, not retyped: `_` is replaced by a space so
 * `next_action` and "next action" are the same noise phrase.
 *
 * POPULATED BY `registerSnapshotVocabulary`, not by an import. Computed at module
 * evaluation it would read `REQUIRED_SNAPSHOT_FIELDS` from snapshot.ts, and in the
 * cycle that snapshot.ts -> candidates.ts creates, one of the two bodies runs
 * first and the other then reads a `const` that does not exist yet.
 *
 * Declared `let` and reassigned rather than built once, because an exported
 * `const` is fixed at evaluation and this value genuinely is not knowable until
 * snapshot.ts has run. `snapshot.ts` asserts the result is non-empty immediately
 * after registering, so a caller that somehow arrives before registration gets a
 * loud failure at load rather than a vocabulary that silently matches nothing -
 * which would let "decisions" through as a claim.
 */
export let FIELD_NAME_NOISE: readonly string[] = Object.freeze([]);

/**
 * Hand this module snapshot.ts's two field-name vocabularies. Called from
 * snapshot.ts's module body, exactly once per process.
 *
 * A hoisted `function` declaration on purpose: snapshot.ts calls it while
 * candidates.ts may still be mid-evaluation (the circular case), and a hoisted
 * function is initialised before any module body executes, so the call cannot hit
 * its own temporal dead zone. An arrow-function `const` here would throw
 * `ReferenceError: Cannot access '...' before initialization` in exactly the order
 * this change exists to make safe.
 */
export function registerSnapshotVocabulary(required: readonly string[], evidence: readonly string[]): readonly string[] {
  FIELD_NAME_NOISE = Object.freeze(
    [...required, ...evidence]
      .map((field) => foldForEquality(field.replace(/_/g, " ")))
      .filter((value) => value !== ""),
  );
  return FIELD_NAME_NOISE;
}

export interface KnowledgeCandidate {
  id: string;
  project: string;
  claim: string;
  reason: string;
  source_snapshot: string | null;
  evidence_ref: string | null;
  status: string;
  created_at: string;
  promoted_record_id: string | null;
}

/** What `extractCandidates` returns: no id, no project, no timestamps yet. */
export type CandidateDraft = Omit<KnowledgeCandidate, "id" | "project" | "created_at">;

export interface SaveCandidatesContext {
  project: string;
  /** The snapshot row these came from. Validated against `records` before use. */
  snapshotId?: string | null;
  /** Injected so tests never read the wall clock. Defaults to now. */
  now?: Date | undefined;
}

export interface SaveCandidatesResult {
  inserted: KnowledgeCandidate[];
  /** Drafts that matched an existing candidate and were therefore not written. */
  skipped: number;
}

export interface PromoteResult {
  /** Ids of the candidates that gained a `promoted_record_id` from this call. */
  promoted: string[];
  /** How many candidates in the record's project were examined. */
  inspected: number;
}

/** One candidate per normalized claim, across the whole extraction. */
function isNoise(text: unknown): boolean {
  if (typeof text !== "string") return true;
  const trimmed = text.trim();
  if (trimmed === "") return true;
  // Code points, not UTF-16 units.
  if (Array.from(trimmed).length < MIN_CANDIDATE_CHARS) return true;
  // Live binding: the vocabulary is assigned by registerSnapshotVocabulary during
  // module evaluation of snapshot.ts, which has always completed by the time any
  // of these functions can be called.
  return FIELD_NAME_NOISE.includes(foldForEquality(trimmed));
}

function evidenceText(item: SnapshotEvidenceItem): string | null {
  if (item === null || typeof item !== "object") return null;
  const value = (item as { evidence?: unknown }).evidence;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // Never invent evidence. An entry with no evidence text gets null, and a null
  // reference is an honest "this claim was not evidenced" rather than a
  // fabricated citation.
  return trimmed === "" ? null : value;
}

/**
 * Extract candidate drafts from a snapshot document. PURE - no database, no
 * clock, and the document is not mutated.
 *
 * Sources, in this fixed order, which is also the tie-break order when two
 * sources state the same claim: `decisions`, `completed`, `blocked`,
 * `evidence[].claim`. `in_progress` is deliberately NOT a source - work that is
 * not finished is not a durable claim - and `important_files` is not one either,
 * because a path is a location, not a claim.
 *
 * An EMPTY list produces ZERO candidates, with no placeholder row. That is the
 * common real case rather than an edge case: the v1 plugin always emits `[]` for
 * `completed`, `in_progress` and `decisions` because the v2 event stream cannot
 * derive them (src/plugin/index.ts).
 */
export function extractCandidates(doc: SnapshotDocument): CandidateDraft[] {
  if (doc === null || typeof doc !== "object") return [];

  const out: CandidateDraft[] = [];
  const seen = new Set<string>();

  const push = (claim: unknown, reason: CandidateReason, evidence: string | null): void => {
    if (isNoise(claim)) return;
    const text = (claim as string).trim();
    const key = foldForEquality(text);
    // Collapse restatements of one claim inside a single extraction, keeping
    // the FIRST source, so the stored `reason` is deterministic too.
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      claim: text,
      reason,
      source_snapshot: null,
      evidence_ref: evidence,
      status: CANDIDATE_STATUS,
      promoted_record_id: null,
    });
  };

  const list = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : []);
  for (const decision of list(doc.decisions)) push(decision, "snapshot_decisions", null);
  for (const completed of list(doc.completed)) push(completed, "snapshot_completed", null);
  for (const blocked of list(doc.blocked)) push(blocked, "snapshot_blocked", null);

  const evidence = Array.isArray(doc.evidence) ? (doc.evidence as SnapshotEvidenceItem[]) : [];
  for (const item of evidence) push(item === null || typeof item !== "object" ? null : item.claim, "snapshot_evidence_claim", evidenceText(item));

  return out;
}

const COLUMNS =
  "id, project, claim, reason, source_snapshot, evidence_ref, status, created_at, promoted_record_id";

function rowToCandidate(row: Record<string, unknown>): KnowledgeCandidate {
  const promoted = row["promoted_record_id"];
  return {
    id: String(row["id"]),
    project: String(row["project"]),
    claim: String(row["claim"]),
    reason: String(row["reason"]),
    source_snapshot: row["source_snapshot"] === null || row["source_snapshot"] === undefined ? null : String(row["source_snapshot"]),
    evidence_ref: row["evidence_ref"] === null || row["evidence_ref"] === undefined ? null : String(row["evidence_ref"]),
    status: String(row["status"]),
    created_at: String(row["created_at"]),
    promoted_record_id: promoted === null || promoted === undefined ? null : String(promoted),
  };
}

/**
 * Persist candidate drafts. IDEMPOTENT per `(project, normalized claim)`:
 * re-extracting and re-saving the same snapshot inserts nothing.
 *
 * `status` is bound from the module constant `CANDIDATE_STATUS`, never from a
 * parameter - which is why no exported function here accepts one.
 */
export function saveCandidates(
  db: DatabaseSync,
  drafts: readonly CandidateDraft[],
  ctx: SaveCandidatesContext,
): SaveCandidatesResult {
  if (typeof ctx !== "object" || ctx === null || typeof ctx.project !== "string" || ctx.project.trim() === "") {
    fail("CANDIDATE_CONTEXT_INVALID", "saveCandidates requires a context with a non-empty project", { project: ctx?.project });
  }
  const list = Array.isArray(drafts) ? drafts : [];
  if (list.length === 0) return { inserted: [], skipped: 0 };

  const snapshotId = ctx.snapshotId ?? null;
  if (snapshotId !== null) {
    // `source_snapshot` is a foreign key into `records`, and foreign keys are
    // on. Refuse a snapshot that is not there rather than letting the write
    // fail later with SQLite's bare constraint message.
    if (getRecord(db, snapshotId) === null) {
      fail(
        "SNAPSHOT_NOT_FOUND",
        `saveCandidates was given snapshotId ${snapshotId}, which is not in this database. Nothing was written.`,
        { snapshotId },
      );
    }
  }

  const now = ctx.now instanceof Date ? ctx.now : new Date();
  const stamp = now.toISOString();

  return withTransaction(db, () => {
    // A single acquisition draft is the hot path. Its id is derived from the
    // same folded claim key used for equality, so an indexed primary-key lookup
    // preserves case/whitespace duplicate semantics without scanning every
    // candidate in the project. Batch snapshot extraction keeps the original
    // map-based comparison because it must compare several drafts together.
    const existing = list.length === 1 ? null : new Map<string, KnowledgeCandidate>();
    if (existing !== null) {
      const rows = db
        .prepare(`SELECT ${COLUMNS} FROM knowledge_candidates WHERE project = ? ORDER BY id ASC`)
        .all(ctx.project) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const candidate = rowToCandidate(row);
        existing.set(foldForEquality(candidate.claim), candidate);
      }
    }

    const inserted: KnowledgeCandidate[] = [];
    let skipped = 0;
    for (const draft of list) {
      const claim = typeof draft?.claim === "string" ? draft.claim.trim() : "";
      if (isNoise(claim)) {
        skipped += 1;
        continue;
      }
      const key = foldForEquality(claim);
      // Derive the suffix from the complete normalized claim. A truncated text
      // prefix is not sufficient: distinct claims sharing that prefix can arrive
      // in separate save calls, where a local counter resets and collides.
      const claimDigest = createHash("sha256").update(`${ctx.project}\u0000${key}`, "utf8").digest("hex").slice(0, 32);
      const id = `kc_${sanitizeId(ctx.project)}_${claimDigest}`;
      if (existing === null) {
        const duplicate = db.prepare("SELECT 1 AS present FROM knowledge_candidates WHERE project=? AND id=? LIMIT 1").get(ctx.project, id);
        if (duplicate !== undefined) {
          skipped += 1;
          continue;
        }
      } else if (existing.has(key)) {
        skipped += 1;
        continue;
      }
      const candidate: KnowledgeCandidate = {
        id,
        project: ctx.project,
        claim,
        reason: String(draft.reason),
        source_snapshot: snapshotId,
        evidence_ref: draft.evidence_ref ?? null,
        // The ONLY place a candidate status is written, and it writes the one
        // literal this module allows itself.
        status: CANDIDATE_STATUS,
        created_at: stamp,
        promoted_record_id: null,
      };
      db.prepare(
        `INSERT INTO knowledge_candidates
           (id, project, claim, reason, source_snapshot, evidence_ref, status, promoted_record_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        candidate.id,
        candidate.project,
        candidate.claim,
        candidate.reason,
        candidate.source_snapshot,
        candidate.evidence_ref,
        candidate.status,
        candidate.created_at,
        candidate.created_at,
      );
      existing?.set(key, candidate);
      inserted.push(candidate);
    }
    return { inserted, skipped };
  });
}

/** Strip a string down to characters that are safe inside an id. */
function sanitizeId(value: string): string {
  return foldForEquality(value).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * The candidates of one project, ordered by id so the list is reproducible.
 */
export function listCandidates(db: DatabaseSync, project: string): KnowledgeCandidate[] {
  if (typeof project !== "string" || project.trim() === "") {
    fail("CANDIDATE_PROJECT_REQUIRED", "listCandidates requires a non-empty project", { project });
  }
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM knowledge_candidates WHERE project = ? ORDER BY id ASC`)
    .all(project) as Array<Record<string, unknown>>;
  return rows.map(rowToCandidate);
}

/**
 * Record that a real `memory_save` confirms a stored candidate.
 *
 * PROMOTION IS A POINTER, NOT A STATUS. This writes `promoted_record_id` and
 * `updated_at`; the candidate's own status is left exactly as it was, which is
 * `UNPROVEN` and always will be. The operator or a later `memory_save` still
 * owns the decision to turn a claim into proven knowledge; this only records
 * that a claim matching this candidate has now been written down.
 *
 * A candidate that already points at a record keeps pointing at it: the first
 * promotion wins, so the pointer is stable and re-saving the same claim cannot
 * repoint history.
 */
export function promoteCandidates(db: DatabaseSync, savedRecord: StoredRecord): PromoteResult {
  if (savedRecord === null || typeof savedRecord !== "object" || typeof savedRecord.id !== "string") {
    fail("PROMOTE_RECORD_INVALID", "promoteCandidates requires a saved record with an id", { record: savedRecord?.id });
  }

  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM knowledge_candidates WHERE project = ? ORDER BY id ASC`)
    .all(savedRecord.project) as Array<Record<string, unknown>>;
  const candidates = rows.map(rowToCandidate);

  // Scoped to the record's own project, so a matching claim in another project
  // can never be promoted by this save.
  const claimKey = foldForEquality(savedRecord.title);
  const bodyKey = foldForEquality(savedRecord.body);
  const matches = candidates.filter(
    (candidate) => candidate.promoted_record_id === null && (foldForEquality(candidate.claim) === claimKey || foldForEquality(candidate.claim) === bodyKey),
  );

  if (matches.length === 0) return { promoted: [], inspected: candidates.length };

  const now = new Date().toISOString();
  withTransaction(db, () => {
    for (const candidate of matches) {
      // No `status` in this statement's column list, by design and by test.
      db.prepare(
        `UPDATE knowledge_candidates SET promoted_record_id = ?, updated_at = ?
         WHERE id = ? AND promoted_record_id IS NULL`,
      ).run(savedRecord.id, now, candidate.id);
    }
  });
  return { promoted: matches.map((candidate) => candidate.id), inspected: candidates.length };
}
