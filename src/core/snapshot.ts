/**
 * Snapshot document: validation, hashing, deduplicated writes (SPEC.md §4, §5).
 *
 * A snapshot is a `records` row with kind='snapshot' whose `body` is the §4
 * JSON document. Every snapshot - from the MCP tool and from the plugin alike -
 * goes through createSnapshot, so validation and dedup cannot be bypassed.
 */

import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, fail, withTransaction } from "./store.ts";
import { isRecordStatus } from "./evidence.ts";
// R3c-I2 (E4). THE EDGE THAT CLOSES THE PLUGIN GAP.
//
// Before this, candidate mining lived in src/mcp/tools.ts, so it ran for MCP calls
// and for nothing else - `src/plugin/index.ts` calls `createSnapshot` directly and
// therefore produced snapshots with zero candidates, silently.
//
// It cannot live here by importing `extractCandidates` alone and leaving
// `FIELD_NAME_NOISE` where it was: that const was built at candidates.ts module
// evaluation from the two constants declared just below, and a `snapshot.ts ->
// candidates.ts` value import is a guaranteed temporal-dead-zone cycle. The root of
// that hazard was removed instead (see candidates.ts: the import is now
// `import type`, and the vocabulary is handed over by the call below), which makes
// this a ONE-WAY runtime edge.
//
// So "every snapshot from the MCP tool and from the plugin alike" - the promise in
// this file's own header - now covers candidate mining too, instead of only
// validation and dedup.
import { extractCandidates, registerSnapshotVocabulary, saveCandidates } from "./candidates.ts";
import { getRecord, isRecordSource, latestSnapshot, type StoredRecord } from "./records.ts";
// R3c. A snapshot's STABILITY is written explicitly rather than left to the
// column default, and the default is wrong for a snapshot: `stability` defaults to
// 'normal', which means UNCLASSIFIED, and a snapshot is not unclassified - it is
// a statement about the state of the world at one moment. See SNAPSHOT_STABILITY.
import { STABILITY_VALUES } from "./freshness.ts";
import {
  TITLE_MAX_CHARS,
  canonicalJson,
  charCount,
  contentHash,
  isPlainObject,
  isoTimestamp,
  newRecordId,
} from "./text.ts";

/** SPEC.md §4: all 12 fields are required; a missing one is a rejection. */
export const REQUIRED_SNAPSHOT_FIELDS = [
  "objective",
  "current_state",
  "completed",
  "in_progress",
  "blocked",
  "decisions",
  "evidence",
  "important_files",
  "next_action",
  "timestamp",
  "project",
  "session_id",
] as const;

export type RequiredSnapshotField = (typeof REQUIRED_SNAPSHOT_FIELDS)[number];

/** Free-text fields. */
export const SNAPSHOT_TEXT_FIELDS = ["objective", "current_state", "next_action"] as const;

/** List-of-strings fields. An empty list is valid state (no blockers, etc.). */
export const SNAPSHOT_LIST_FIELDS = [
  "completed",
  "in_progress",
  "blocked",
  "decisions",
  "important_files",
] as const;

/** The four keys of every snapshot evidence entry. */
export const SNAPSHOT_EVIDENCE_KEYS = ["claim", "status", "evidence", "at"] as const;

/**
 * R3c-I2 (E4). Hand candidates.ts its noise vocabulary, from here, now that both
 * constants exist.
 *
 * Placed at module scope rather than lazily on first use so that a caller can never
 * observe an unregistered vocabulary - an empty one matches nothing, which would
 * silently promote the literal string "decisions" to a knowledge claim. That is not
 * hypothetical: doing this half of the change alone made two tests in
 * tests/candidates.test.ts fail in exactly that way before this call existed.
 *
 * `registerSnapshotVocabulary` is a hoisted function declaration in candidates.ts
 * precisely so that this call is safe even when candidates.ts is mid-evaluation.
 */
if (registerSnapshotVocabulary(REQUIRED_SNAPSHOT_FIELDS, SNAPSHOT_EVIDENCE_KEYS).length === 0) {
  throw new Error(
    "registerSnapshotVocabulary built an empty vocabulary from REQUIRED_SNAPSHOT_FIELDS + SNAPSHOT_EVIDENCE_KEYS; every field-name restatement would be mined as a claim",
  );
}

export interface SnapshotEvidenceItem {
  claim: string;
  status: string;
  evidence: string;
  at: string;
}

export interface SnapshotDocument {
  objective: string;
  current_state: string;
  completed: string[];
  in_progress: string[];
  blocked: string[];
  decisions: string[];
  evidence: SnapshotEvidenceItem[];
  important_files: string[];
  next_action: string;
  timestamp: string;
  project: string;
  session_id: string | null;
}

/**
 * Fields excluded from the snapshot content_hash.
 *
 * `timestamp` is excluded by SPEC.md §5 outright. `session_id` is excluded
 * because `TASK.md` (section *N4 - FIRST-SESSION-WINS*, which SPEC.md's own
 * preamble makes binding on conflict) requires that for the relevant case "первая
 * сессия выигрывает/сохраняет существующую запись": the same state
 * arriving from a different session is not a state change, and hashing
 * `session_id` would mint one snapshot per session forever. An earlier revision
 * of this comment justified the exclusion with the phrase "фактически
 * не изменился"; that phrase occurs zero times in
 * TASK.md, so the citation has been removed rather than repointed.
 * `project` stays in the hash and also scopes the "latest snapshot" lookup.
 */
export const SNAPSHOT_HASH_IGNORED_KEYS: readonly string[] = ["timestamp", "session_id"];

/** What the caller supplies; `timestamp`, `project`, `session_id` may be derived. */
export interface SnapshotInput {
  objective?: unknown;
  current_state?: unknown;
  completed?: unknown;
  in_progress?: unknown;
  blocked?: unknown;
  decisions?: unknown;
  evidence?: unknown;
  important_files?: unknown;
  next_action?: unknown;
  timestamp?: string | undefined;
  project?: string | undefined;
  session_id?: string | null | undefined;
}

export interface SnapshotContext {
  /** Used to derive `timestamp`; generated ONCE per operation and reused. */
  now?: Date | undefined;
  /** SPEC.md §6: defaults to the project of the calling session. */
  project?: string | undefined;
  /** SPEC.md §6: taken from request metadata, never a model-visible argument. */
  sessionId?: string | null | undefined;
}

export interface SnapshotValidationOk {
  ok: true;
  document: SnapshotDocument;
}

export interface SnapshotValidationError {
  ok: false;
  code: string;
  message: string;
  /** Every missing field, named, in document order. */
  missing: string[];
  /** Fields present but of the wrong shape, named the same way. */
  invalid: string[];
}

export type SnapshotValidation = SnapshotValidationOk | SnapshotValidationError;

const ISO_8601 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;

export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_8601.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

/**
 * Validate a §4 snapshot document.
 *
 * Missing required fields are never silently filled: the result names every one
 * of them, including the fields of a malformed evidence entry
 * (`evidence[0].evidence`), so a single rejection tells the caller the whole
 * list instead of one field per round trip.
 */
export function validateSnapshot(doc: unknown): SnapshotValidation {
  const missing: string[] = [];
  const invalid: string[] = [];

  if (!isPlainObject(doc)) {
    return {
      ok: false,
      code: "SNAPSHOT_INVALID",
      message:
        "snapshot rejected (document must be a JSON object; received " +
        (Array.isArray(doc) ? "an array" : doc === null ? "null" : typeof doc) +
        ")",
      missing: [...REQUIRED_SNAPSHOT_FIELDS],
      invalid: [],
    };
  }

  for (const field of REQUIRED_SNAPSHOT_FIELDS) {
    if (!Object.hasOwn(doc, field)) missing.push(field);
  }

  const checkText = (field: string): void => {
    if (missing.includes(field)) return;
    const value = doc[field];
    if (typeof value !== "string" || value.trim() === "") {
      invalid.push(`${field} must be a non-empty string`);
    }
  };
  const checkList = (field: string): void => {
    if (missing.includes(field)) return;
    const value = doc[field];
    if (!Array.isArray(value)) {
      invalid.push(`${field} must be an array of strings`);
      return;
    }
    const bad = value.findIndex((item) => typeof item !== "string");
    if (bad >= 0) invalid.push(`${field}[${bad}] must be a string`);
  };

  for (const field of SNAPSHOT_TEXT_FIELDS) checkText(field);
  for (const field of SNAPSHOT_LIST_FIELDS) checkList(field);
  checkText("project");

  if (!missing.includes("timestamp") && !isIsoTimestamp(doc["timestamp"])) {
    invalid.push("timestamp must be an ISO-8601 date-time string");
  }

  if (!missing.includes("session_id")) {
    const value = doc["session_id"];
    if (value !== null && (typeof value !== "string" || value.trim() === "")) {
      invalid.push("session_id must be a non-empty string or null");
    }
  }

  if (!missing.includes("evidence")) {
    const value = doc["evidence"];
    if (!Array.isArray(value)) {
      invalid.push("evidence must be an array of {claim,status,evidence,at} objects");
    } else {
      value.forEach((item, index) => {
        if (!isPlainObject(item)) {
          invalid.push(`evidence[${index}] must be an object`);
          return;
        }
        for (const key of SNAPSHOT_EVIDENCE_KEYS) {
          if (!Object.hasOwn(item, key)) {
            missing.push(`evidence[${index}].${key}`);
          }
        }
        // `claim` must always say something. `evidence` may legitimately be an
        // empty string for a non-PROVEN entry: recording a CLAIM that is not
        // yet evidenced is the whole point of CLAIM != EVIDENCE. It becomes
        // mandatory only when the entry claims PROVEN.
        if (Object.hasOwn(item, "claim")) {
          const claim = item["claim"];
          if (typeof claim !== "string" || claim.trim() === "") {
            invalid.push(`evidence[${index}].claim must be a non-empty string`);
          }
        }
        if (Object.hasOwn(item, "evidence")) {
          const text = item["evidence"];
          if (typeof text !== "string") {
            invalid.push(`evidence[${index}].evidence must be a string`);
          } else if (text.trim() === "" && item["status"] === "PROVEN") {
            invalid.push(`evidence[${index}] claims PROVEN but carries no evidence text`);
          }
        }
        if (Object.hasOwn(item, "status")) {
          if (!isRecordStatus(item["status"])) {
            invalid.push(`evidence[${index}].status must be one of PROVEN, UNPROVEN, BLOCKED, SUPERSEDED`);
          }
        }
        if (Object.hasOwn(item, "at") && !isIsoTimestamp(item["at"])) {
          invalid.push(`evidence[${index}].at must be an ISO-8601 date-time string`);
        }
      });
    }
  }

  if (missing.length === 0 && invalid.length === 0) {
    return { ok: true, document: doc as unknown as SnapshotDocument };
  }

  const parts: string[] = [];
  if (missing.length > 0) parts.push(`missing required fields: ${missing.join(", ")}`);
  if (invalid.length > 0) parts.push(`invalid fields: ${invalid.join(", ")}`);
  return {
    ok: false,
    code: "SNAPSHOT_INVALID",
    message: `snapshot rejected (${parts.join("; ")})`,
    missing,
    invalid,
  };
}

/**
 * validateSnapshot + throw, as a BlackBirdError that keeps the structured
 * `missing` / `invalid` lists so the MCP layer can return them to the caller.
 */
export function assertSnapshot(doc: unknown): SnapshotDocument {
  const validation = validateSnapshot(doc);
  if (!validation.ok) {
    throw new BlackBirdError(validation.code, validation.message, {
      missing: validation.missing,
      invalid: validation.invalid,
    });
  }
  return validation.document;
}

/**
 * Assemble the full 12-field document from caller input plus server-derived
 * context.
 *
 * A key the caller omitted is left out entirely rather than set to `undefined`,
 * so the validation reports it as MISSING rather than as malformed. JSON input
 * has no `undefined`, and the two cases deserve different messages.
 */
export function buildSnapshotDocument(
  input: SnapshotInput,
  context: SnapshotContext = {},
): Record<string, unknown> {
  const now = context.now instanceof Date ? context.now : new Date();
  const document: Record<string, unknown> = {};
  for (const field of [
    "objective",
    "current_state",
    "completed",
    "in_progress",
    "blocked",
    "decisions",
    "evidence",
    "important_files",
    "next_action",
    "timestamp",
  ] as const) {
    if (input[field] !== undefined) document[field] = input[field];
  }
  // Derived exactly once here, and reused for created_at/updated_at.
  if (document["timestamp"] === undefined) document["timestamp"] = isoTimestamp(now);
  const project = input.project ?? context.project;
  if (project !== undefined) document["project"] = project;
  document["session_id"] =
    input.session_id === undefined ? (context.sessionId ?? null) : input.session_id;
  return document;
}

export function snapshotContentHash(document: SnapshotDocument): string {
  return contentHash(document, SNAPSHOT_HASH_IGNORED_KEYS);
}

/**
 * R3c. A snapshot row's stability, decided here rather than inferred.
 *
 * `volatile` is not a guess about this snapshot's content; it is what the class
 * MEANS. A snapshot is "what we believed at time T": it goes stale the moment the
 * project moves, and freshness.ts decays volatile knowledge fastest for exactly
 * that reason. Classifying snapshots as `normal` (the column default, i.e.
 * UNCLASSIFIED) made every snapshot rank as ordinary project knowledge forever.
 *
 * BEFORE R3c the INSERT below named only the thirteen v1 columns, so this value
 * was never supplied and every snapshot row silently read 'normal'.
 */
export const SNAPSHOT_STABILITY = "volatile";

/**
 * R3c. A snapshot row's provenance. It is written by snapshot.ts, from a §4
 * document, so it is "snapshot" - the one member of RECORD_SOURCES this module
 * can honestly assert. BEFORE R3c the column was not named by the INSERT, so
 * every snapshot row read NULL: "not recorded", for a provenance the writer
 * knew perfectly well.
 */
export const SNAPSHOT_SOURCE = "snapshot";

// Both constants are checked against the closed sets at module load, so a future
// edit that renames a stability class or a source turns into an immediate,
// obvious failure rather than a row that violates an assumption no reader can
// check. This runs once per process, at import, and throws rather than repairs.
if (!(STABILITY_VALUES as readonly string[]).includes(SNAPSHOT_STABILITY)) {
  throw new Error(
    `SNAPSHOT_STABILITY ${JSON.stringify(SNAPSHOT_STABILITY)} is not one of ${STABILITY_VALUES.join(", ")}; the v2 stability column is a closed set`,
  );
}
if (!isRecordSource(SNAPSHOT_SOURCE)) {
  throw new Error(`SNAPSHOT_SOURCE ${JSON.stringify(SNAPSHOT_SOURCE)} is not one of the RECORD_SOURCES`);
}

export interface CreateSnapshotResult {
  id: string;
  /** False when the state was unchanged and NOTHING was written. */
  created: boolean;
  /** 'unchanged' when created is false. */
  reason?: string;
  /** Id of the snapshot this one superseded, when it created a new row. */
  superseded: string | null;
  record: StoredRecord;
  /**
   * R3c-I2 (E4). Candidates mined from the STORED document - the row that was just
   * written, hash included - rather than from the caller's arguments. Always 0 when
   * `created` is false: an unchanged snapshot wrote nothing, so re-mining it could
   * only reproduce candidates that already exist.
   */
  candidates: number;
  /**
   * Set only when mining FAILED. The snapshot is already committed and is the
   * primary artefact, so a candidate-table failure is reported as a code on a
   * successful result and never as a thrown error, which would tell the caller the
   * snapshot did not happen when it did.
   */
  candidates_error?: string;
}

/**
 * Create a snapshot, deduplicated by content hash (SPEC.md §5).
 *
 * - Same hash as the project's latest non-superseded snapshot =>
 *   { created:false, reason:'unchanged', id:<existing> } with NO write at all,
 *   not even an updated_at touch.
 * - Any state change => a new row, and the previous snapshot is superseded in
 *   the same transaction, so `supersedes`/`superseded_by` are both set or neither.
 * - A snapshot row's status is always UNPROVEN: a snapshot records what was
 *   believed at one moment and is never a proof by itself (SPEC.md §7).
 */
export function createSnapshot(
  db: DatabaseSync,
  input: SnapshotInput,
  context: SnapshotContext = {},
): CreateSnapshotResult {
  const now = context.now instanceof Date ? context.now : new Date();
  const document = assertSnapshot(buildSnapshotDocument(input, { ...context, now }));

  const objectiveChars = charCount(document.objective);
  if (objectiveChars > TITLE_MAX_CHARS) {
    fail(
      "TITLE_TOO_LONG",
      `objective is ${objectiveChars} characters; the stored title column holds at most ${TITLE_MAX_CHARS}. Shorten the objective (the full text stays in current_state).`,
      { chars: objectiveChars, max: TITLE_MAX_CHARS },
    );
  }

  const hash = snapshotContentHash(document);
  const unchangedFor = (existing: StoredRecord): CreateSnapshotResult | null =>
    existing.content_hash === hash
      ? { id: existing.id, created: false, reason: "unchanged", superseded: null, record: existing, candidates: 0 }
      : null;

  const before = latestSnapshot(db, document.project);
  if (before !== null) {
    const unchanged = unchangedFor(before);
    if (unchanged !== null) return unchanged;
  }

  const id = newRecordId();
  const timestamp = isoTimestamp(now);

  const written = withTransaction(db, () => {
    // Re-read inside the transaction: a concurrent writer may have landed
    // between the check above and BEGIN IMMEDIATE.
    const current = latestSnapshot(db, document.project);
    if (current !== null) {
      const unchanged = unchangedFor(current);
      if (unchanged !== null) return unchanged;
    }

    // R3c: `stability` and `source` are NAMED here. Leaving them out made every
    // snapshot read stability='normal' and source=NULL - a snapshot silently
    // classified as ordinary project knowledge with no provenance, which is the
    // defect R2's own column list created and this INSERT never corrected.
    db.prepare(
      `INSERT INTO records
         (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by,
          content_hash, stability, source, created_at, updated_at)
       VALUES (?, 'snapshot', ?, ?, ?, ?, ?, 'UNPROVEN', ?, NULL, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      document.project,
      document.session_id,
      document.objective,
      canonicalJson(document),
      JSON.stringify({ evidence_count: document.evidence.length }),
      current === null ? null : current.id,
      hash,
      SNAPSHOT_STABILITY,
      SNAPSHOT_SOURCE,
      timestamp,
      timestamp,
    );

    if (current !== null) {
      const result = db
        .prepare(
          `UPDATE records SET superseded_by = ?, status = 'SUPERSEDED', updated_at = ?
           WHERE id = ? AND superseded_by IS NULL`,
        )
        .run(id, timestamp, current.id);
      if (Number(result.changes) !== 1) {
        fail("ALREADY_SUPERSEDED", `snapshot ${current.id} was superseded concurrently; nothing was written.`, {
          supersedes: current.id,
          newId: id,
        });
      }
    }

    const record = getRecord(db, id);
    if (record === null) {
      fail("INSERT_INVISIBLE", `snapshot ${id} was not readable immediately after insert`, { id });
    }

    const result: CreateSnapshotResult = {
      id,
      created: true,
      superseded: current === null ? null : current.id,
      record,
      candidates: 0,
    };
    return result;
  });

  if (!written.created) return written;

  // R3c-I2 (E4). Candidate mining, HERE, for every caller - which is what closes
  // the plugin gap.
  //
  // Deliberately AFTER `withTransaction` returns. Mining inside the transaction
  // would let a candidate-table failure roll back a snapshot that had already
  // succeeded, converting a secondary concern into data loss; and mining inside it
  // would also mean the candidates and the snapshot commit or die together, which
  // is not a relationship either of them deserves.
  try {
    const stored = JSON.parse(written.record.body) as SnapshotDocument;
    const drafts = extractCandidates(stored);
    const saved = saveCandidates(db, drafts, {
      project: stored.project,
      snapshotId: written.id,
      now,
    });
    return { ...written, candidates: saved.inserted.length };
  } catch (error) {
    return {
      ...written,
      candidates: 0,
      candidates_error: error instanceof BlackBirdError ? error.code : "CANDIDATES_UNAVAILABLE",
    };
  }
}
