/**
 * §9 SESSION STATE (TASK.md §9; SPEC-3.0-CLUSTER.md §2 `session_state` DDL,
 * §4 row 8).
 *
 * §9 IN FULL, BECAUSE BOTH HALVES OF IT ARE LOAD-BEARING
 * ------------------------------------------------------
 *     Не путать session state с long-term memory.     <- a prohibition
 *     Хранить отдельно: goal, status, active_files,
 *       active_entities, current_plan, open_questions,
 *       last_action, next_action                      <- a location
 *     Session state должен легко восстанавливаться
 *       после compaction/restart.                     <- a durability promise
 *
 * §9'S PROHIBITION IS STRUCTURAL, NOT A COMMENT
 * ----------------------------------------------
 * The obvious way to build "session state" is to call `saveRecord`. That is
 * exactly the conflation §9 forbids, so this module avoids it in three
 * independent ways rather than one:
 *
 *   1. IT IMPORTS NOTHING FROM `core/records.ts`. The imports below are
 *      `node:sqlite` as a TYPE (erased by native type stripping) and
 *      `../core/store.ts` for `fail` / `withTransaction` / `BlackBirdError`. There
 *      is no `saveRecord` in scope to reach for, so there is no code path from
 *      here to `records`.
 *   2. THE ONLY SQL IN THIS FILE NAMES `session_state`. Every statement is
 *      `INSERT INTO session_state` / `SELECT ... FROM session_state` / one
 *      `sqlite_master` probe. A test greps this file's own source for a write to
 *      `records` and asserts it never appears.
 *   3. THE WRITE IS A SINGLE ROW IN ANOTHER TABLE. `writeSessionState` writes one
 *      `session_state` row and nothing else, and a test counts the rows in
 *      `records` before and after a write to show the count is unchanged.
 *
 * The third point also answers "never appears in a memory search" concretely:
 * `session_state` is not FTS5-backed and holds no row in `records`, so the shipped
 * `searchRecords` / `retrieve` path — which reads `records_fts` — cannot reach it.
 * The test proves that by searching for text that exists ONLY in session state and
 * asserting zero hits, with a negative control showing the same text in a real
 * record DOES hit. A search that returned nothing for everything would satisfy the
 * same assertion vacuously, so the control is what makes the result mean anything.
 *
 * §9'S DURABILITY PROMISE, MODELLED CONCRETELY
 * --------------------------------------------
 * `survivesCompaction` does not return `true`. It takes the state as it was
 * OBSERVED before a compaction event and reports, per field, what came back, what
 * changed, what was lost, and whether the row is still restorable as one object.
 * The event is a value, not a clock: `CompactionEvent` carries an injected `at`,
 * and the only `new Date()` in this file is `writeSessionState`'s `updated_at`
 * default, which is itself injectable through `options.now`.
 *
 * WHAT COMPACTION ACTUALLY DOES TO A SQLITE FILE
 * ----------------------------------------------
 * A compaction drops conversation text. It does not drop a committed row in
 * another table, and that is the whole point of putting session state in its own
 * table instead of inside the transcript: the state is not IN the thing that gets
 * dropped. This module therefore never simulates compaction by deleting anything
 * and never claims to. The tests measure the real thing — write a state, run a
 * compaction event against it, read it back, close the store, reopen the file and
 * read it again from a NEW handle — which is stronger than a simulation would be,
 * because a reopen is a real "after restart", and §9 names restart as well as
 * compaction.
 *
 * IDEMPOTENCE, DECIDED RATHER THAN LEFT OPEN (the brief asked for a decision)
 * -------------------------------------------------------------------------
 * `writeSessionState` is IDEMPOTENT ON (session_id), NOT VERSIONED. The decision
 * is deliberate and it is the one §9's field list implies: there is no `revision`
 * or `version` column in the shipped DDL, and a session's working state is a
 * REPLACEMENT, not an append-only log — the `goal` is what the goal is now, not a
 * list of goals the session once had. Keeping a history would BE long-term memory,
 * which §9's first sentence forbids in the same breath.
 *
 * So one `session_id` holds exactly one row, written by a single
 * `INSERT ... ON CONFLICT(session_id) DO UPDATE`. Two identical calls leave one
 * row with identical content; a changed field is REPLACED, not merged. The test
 * asserts both halves, because an "idempotent" upsert that also merged would pass
 * only the first.
 *
 * §23 DEGRADATION IS IMPLEMENTED, NOT DESCRIBED
 * ----------------------------------------------
 * Two failure modes are handled with the same typed-error discipline
 * `core/cluster-meta.ts` uses, and both are exercised against a real fixture:
 *   - a pre-v3 database (no `session_state`): `isSessionStateAvailable` answers
 *     false and every read/write raises `SESSION_DB_ERROR`, with the original
 *     "no such table" message preserved in `details.cause`;
 *   - a CLOSED handle: same code, with `details.native_code` = ERR_INVALID_STATE.
 * `readSessionState` additionally answers `null` for "this session has no row",
 * which is a DIFFERENT answer from "the read failed" — collapsing the two would
 * turn a closed handle into a silent claim that nothing is known.
 *
 * NO CLOCK IN LOGIC (SPEC §5 rule 5)
 * ----------------------------------
 * `updated_at` is the only wall-clock value and it is a PARAMETER
 * (`WriteSessionStateOptions.now`). Nothing else here reads a clock, and
 * `CompactionEvent.at` is likewise supplied by the caller.
 */

import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, fail, withTransaction } from "../core/store.ts";

/* ========================================================================== */
/* §9 the field list, verbatim                                                */
/* ========================================================================== */

/**
 * §9's eight fields, in the order the brief lists them, as a frozen runtime
 * manifest.
 *
 * The DDL order happens to be the same (`goal, status, active_files,
 * active_entities, current_plan, open_questions, last_action, next_action`), which
 * is a coincidence this file does not rely on: a test asserts the array against
 * §9's own list, so a future DDL reorder cannot silently change which column is
 * read into which property.
 */
export const SESSION_STATE_FIELDS = Object.freeze([
  "goal",
  "status",
  "active_files",
  "active_entities",
  "current_plan",
  "open_questions",
  "last_action",
  "next_action",
] as const);
export type SessionStateField = (typeof SESSION_STATE_FIELDS)[number];

/**
 * §9's three fields the DDL annotates `-- JSON array`. They are the only ones
 * stored as JSON, and they are validated as real arrays on write and parsed on
 * read. A value that is not a JSON array is REFUSED rather than stored, because a
 * `session_state` row holding `active_files = "not-an-array"` is a restorer that
 * cannot restore — and a session is exactly when a broken value costs the most.
 */
export const SESSION_JSON_FIELDS: readonly SessionStateField[] = Object.freeze([
  "active_files",
  "active_entities",
  "open_questions",
] as const);

/**
 * The value of one `session_state` row, as §9 names it.
 *
 * The three list fields are `string[]` and never `null`: an absent list and an
 * empty list are the same statement ("nothing is open"), and returning `null`
 * would force every caller to write `?? []`. The five scalar fields are
 * `string | null` because §9 lists things a session MAY have, and "no goal stated
 * yet" is a real state distinct from the empty string.
 */
export interface SessionState {
  goal: string | null;
  status: string | null;
  active_files: string[];
  active_entities: string[];
  current_plan: string | null;
  open_questions: string[];
  last_action: string | null;
  next_action: string | null;
}

/** A row plus the two columns §9 does not name but restoration needs. */
export interface SessionStateRow extends SessionState {
  session_id: string;
  /** The injected clock value, stored verbatim. Never parsed for storage. */
  updated_at: string;
}

/** What a caller writes. Every field optional; an omitted one is stored NULL/`[]`. */
export type SessionStateInput = Partial<SessionState>;

/* ========================================================================== */
/* error plumbing — mirrors core/cluster-meta.ts, one code namespace           */
/* ========================================================================== */

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `an array of ${value.length}`;
  return typeof value;
}

/**
 * Convert anything that is not already a `BlackBirdError` into one, under THIS
 * module's own code.
 *
 * The code is `SESSION_DB_ERROR` rather than a reuse of cluster-meta's
 * `META_DB_ERROR`: `session_state` is not a `record_meta` side table,
 * `cluster-meta.ts` is not its owner, and a caller branching on the code must be
 * able to tell which table went missing. The SHAPE is identical, deliberately,
 * because it was measured there: a handle used after `close()` raises a bare
 * `Error` with `code: 'ERR_INVALID_STATE'` and the message "database is not
 * open" — a `node:sqlite` code, not a project one. Preserved as `details.cause`
 * and `details.native_code`, so nothing is lost in the conversion.
 */
function wrapDbError(operation: string, error: unknown): never {
  if (error instanceof BlackBirdError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const nativeCode = (error as { code?: unknown })?.["code"];
  fail(`SESSION_DB_ERROR`, `${operation} failed: ${message}`, {
    operation,
    cause: message,
    native_code: typeof nativeCode === "string" ? nativeCode : null,
  });
}

/** Run a DB closure with every non-BlackBirdError converted to a typed refusal. */
function guarded<T>(operation: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    wrapDbError(operation, error);
  }
}

/* ========================================================================== */
/* validators — total, typed, and they never write                           */
/* ========================================================================== */

function requireSessionId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail("SESSION_FIELD_INVALID", `${field} must be a non-empty session id string`, { field });
  }
  return value;
}

/** An optional scalar: `undefined`/`null` -> NULL, anything else must be a string. */
function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail("SESSION_FIELD_INVALID", `${field} must be a string or null, received ${typeof value}`, { field });
  }
  return value;
}

/**
 * An optional list: `undefined`/`null` -> the empty array, and anything that is
 * not a real array of strings is REFUSED.
 *
 * The refusal is the requirement. The DDL comment says `-- JSON array`, so a
 * caller that hands `active_files: "src/index.ts"` (a bare string, the shape a
 * shell-friendly API is tempted to accept) must not have it stored as a JSON
 * string: a restorer reading `JSON.parse` would then hold a string where it
 * expects a list, and the failure would surface at COMPACTION time, which is the
 * worst possible moment to discover it.
 *
 * `Array.isArray` is the test, so an array-like object, a `Set` and a typed array
 * are all refused rather than coerced.
 */
function optionalStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    fail("SESSION_FIELD_INVALID", `${field} must be an array of strings, received ${describe(value)}`, { field });
  }
  return value.map((item, index) => {
    if (typeof item !== "string") {
      fail("SESSION_FIELD_INVALID", `${field}[${index}] must be a string, received ${describe(item)}`, {
        field,
        index,
      });
    }
    return item;
  });
}

/* ========================================================================== */
/* row mapping                                                                 */
/* ========================================================================== */

/**
 * Parse one stored JSON column into a real string array.
 *
 * Three cases, and the distinction between them is the point:
 *   - NULL          -> `[]`. "Nothing recorded" is a legitimate value of a list.
 *   - valid JSON    -> the parsed array, validated element by element.
 *   - anything else -> a typed refusal `SESSION_FIELD_CORRUPT`.
 *
 * The corrupt case is REFUSED rather than smoothed to `[]`. A session state whose
 * `open_questions` cannot be read is a fact the operator needs to see at restore
 * time; silently reporting "no open questions" is the one answer guaranteed to be
 * wrong, because it tells the resumer there is nothing to follow up on. Same
 * treatment `core/cluster-meta.ts` gives a stored value outside its closed set
 * (`LIFECYCLE_STATUS_CORRUPT`), and for the same reason.
 */
function parseJsonList(raw: unknown, field: string, sessionId: string): string[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw !== "string") {
    fail("SESSION_FIELD_CORRUPT", `session_state row ${sessionId} holds a non-text ${field}`, {
      session_id: sessionId,
      field,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(
      "SESSION_FIELD_CORRUPT",
      `session_state row ${sessionId} holds unparseable ${field}: ${(error as Error).message}`,
      { session_id: sessionId, field },
    );
  }
  if (!Array.isArray(parsed)) {
    fail("SESSION_FIELD_CORRUPT", `session_state row ${sessionId} holds ${field} that is not a JSON array`, {
      session_id: sessionId,
      field,
    });
  }
  return parsed.map((item, index) => {
    if (typeof item !== "string") {
      fail("SESSION_FIELD_CORRUPT", `session_state row ${sessionId} holds ${field}[${index}] that is not a string`, {
        session_id: sessionId,
        field,
        index,
      });
    }
    return item;
  });
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

const SESSION_COLUMNS = [
  "session_id",
  "goal",
  "status",
  "active_files",
  "active_entities",
  "current_plan",
  "open_questions",
  "last_action",
  "next_action",
  "updated_at",
] as const;

const SESSION_SELECT = `SELECT ${SESSION_COLUMNS.join(", ")} FROM session_state WHERE session_id = ?`;

function rowToState(row: Record<string, unknown>): SessionStateRow {
  const sessionId = String(row["session_id"]);
  const updatedAt = row["updated_at"];
  if (typeof updatedAt !== "string" || updatedAt.trim() === "") {
    fail("SESSION_FIELD_CORRUPT", `session_state row ${sessionId} holds an empty updated_at`, {
      session_id: sessionId,
      field: "updated_at",
    });
  }
  return {
    session_id: sessionId,
    goal: text(row["goal"]),
    status: text(row["status"]),
    active_files: parseJsonList(row["active_files"], "active_files", sessionId),
    active_entities: parseJsonList(row["active_entities"], "active_entities", sessionId),
    current_plan: text(row["current_plan"]),
    open_questions: parseJsonList(row["open_questions"], "open_questions", sessionId),
    last_action: text(row["last_action"]),
    next_action: text(row["next_action"]),
    updated_at: updatedAt,
  };
}

/* ========================================================================== */
/* §23 capability check                                                        */
/* ========================================================================== */

/**
 * Can this connection serve `session_state` at all?
 *
 * Asks `sqlite_master` and answers a boolean. It raises nothing, so it is safe to
 * call as a precondition on a path that must continue either way (§23). Answers
 * `false` for a v1 or v2 database — exactly the pre-v3 state a user upgrading from
 * BBDB 2.0 opens.
 *
 * A separate function from `core/cluster-meta.ts`'s `isClusterMetaAvailable` rather
 * than a widened version of it: that function checks three specific tables it owns,
 * and asking it about `session_state` would make it own a table it does not. This
 * module is the owner of `session_state` access and this is its capability check.
 */
export function isSessionStateAvailable(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("session_state") as { name: string } | undefined;
    return row !== undefined;
  } catch {
    // A closed handle lands here: the capability question is answered "no" rather
    // than by raising, because the caller's next move is a graceful fallback and a
    // throw here would be the thing that prevents it.
    return false;
  }
}

/* ========================================================================== */
/* read / write                                                                */
/* ========================================================================== */

/**
 * Read one session's state, or `null` when it has no row.
 *
 * `null` means exactly "no row", never "the read failed": a failed read raises
 * `SESSION_DB_ERROR`. Those are different claims, and a caller that cannot tell
 * them apart will report "this session has no working state" when the truth is
 * "the store is gone", which is the failure §23 exists to prevent.
 */
export function readSessionState(db: DatabaseSync, sessionId: string): SessionStateRow | null {
  const id = requireSessionId(sessionId, "sessionId");
  return guarded("readSessionState", () => {
    const row = db.prepare(SESSION_SELECT).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToState(row);
  });
}

/** Optional controls for {@link writeSessionState}. */
export interface WriteSessionStateOptions {
  /**
   * ISO stamp for `updated_at`. Defaults to the wall clock; inject to be
   * deterministic. This is the ONLY clock read in this file and it is a default on
   * an optional parameter, not a call buried in logic.
   */
  now?: string | undefined;
}

/**
 * Write (or REPLACE) one session's state. IDEMPOTENT on `session_id`.
 *
 * IDEMPOTENCE, not versioning — see the file header for the reasoning and the
 * tests that assert which of the two this is. In short: §9's field list describes
 * a session's CURRENT state, the DDL has one row per `session_id` and no revision
 * column, and keeping a history of goals would be long-term memory, which §9's
 * first sentence forbids.
 *
 * Two properties worth naming separately:
 *   - REPLACEMENT, not merge. A field the caller omits is stored as NULL/`[]`, not
 *     inherited from the previous row. That is deliberate: an inherited value is
 *     indistinguishable from one the caller just asserted, and a session whose
 *     `goal` silently survives the moment it abandons that goal is worse than one
 *     that reports no goal.
 *   - ATOMIC. One `INSERT ... ON CONFLICT DO UPDATE` inside `withTransaction`, so
 *     no caller can observe a half-updated state — the thing a restorer reads.
 *
 * Every caller-supplied field is validated BEFORE the transaction opens, so an
 * invalid write leaves the existing row exactly as it was.
 */
export function writeSessionState(
  db: DatabaseSync,
  sessionId: string,
  state: SessionStateInput = {},
  options: WriteSessionStateOptions = {},
): SessionStateRow {
  const id = requireSessionId(sessionId, "sessionId");
  if (state === null || typeof state !== "object" || Array.isArray(state)) {
    fail("SESSION_FIELD_INVALID", "session state must be an object", { field: "state" });
  }

  const goal = optionalText(state.goal, "goal");
  const status = optionalText(state.status, "status");
  const activeFiles = optionalStringList(state.active_files, "active_files");
  const activeEntities = optionalStringList(state.active_entities, "active_entities");
  const currentPlan = optionalText(state.current_plan, "current_plan");
  const openQuestions = optionalStringList(state.open_questions, "open_questions");
  const lastAction = optionalText(state.last_action, "last_action");
  const nextAction = optionalText(state.next_action, "next_action");

  const now = options?.now ?? new Date().toISOString();
  if (typeof now !== "string" || now.trim() === "") {
    fail("SESSION_FIELD_INVALID", "options.now must be a non-empty ISO timestamp string", { field: "now" });
  }

  return guarded("writeSessionState", () =>
    withTransaction(db, () => {
      // ONE statement, naming `session_state` and nothing else — the whole of §9's
      // "хранить отдельно", and the reason a test can grep this file and find no
      // write to `records` anywhere in it.
      db.prepare(
        `INSERT INTO session_state
           (session_id, goal, status, active_files, active_entities,
            current_plan, open_questions, last_action, next_action, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           goal            = excluded.goal,
           status          = excluded.status,
           active_files    = excluded.active_files,
           active_entities = excluded.active_entities,
           current_plan    = excluded.current_plan,
           open_questions  = excluded.open_questions,
           last_action     = excluded.last_action,
           next_action     = excluded.next_action,
           updated_at      = excluded.updated_at`,
      ).run(
        id,
        goal,
        status,
        JSON.stringify(activeFiles),
        JSON.stringify(activeEntities),
        currentPlan,
        JSON.stringify(openQuestions),
        lastAction,
        nextAction,
        now,
      );

      const row = db.prepare(SESSION_SELECT).get(id) as Record<string, unknown>;
      return rowToState(row);
    }),
  );
}

/* ========================================================================== */
/* §9 compaction / restart                                                     */
/* ========================================================================== */

/**
 * A compaction (or restart) event, as a VALUE.
 *
 * `at` is supplied by the caller and never read from a clock here — this module
 * does not know when compaction happens, and a wall-clock read inside a durability
 * check would make the check depend on the machine rather than on the data.
 * `kind` distinguishes a conversation compaction from a full process restart,
 * because §9 names both and they are the same test with different wording.
 */
export interface CompactionEvent {
  at: string;
  kind?: string | undefined;
}

/** What a restorer can and cannot get back. A field-level answer, not a boolean. */
export interface CompactionOutcome {
  session_id: string;
  /** The event's `at`, echoed so a report needs no second source. */
  at: string;
  kind: string;
  /** True when a row exists AFTER the event. */
  present: boolean;
  /** True when `restored` is a whole §9 state and nothing was lost. */
  restorable: boolean;
  /** The state read after the event, or null when there is no row. */
  restored: SessionStateRow | null;
  /** True when the state's `updated_at` is strictly older than the event's `at`. */
  written_before_event: boolean;
  /** §9 fields whose value differs from `before`, in §9's order. */
  changed_fields: SessionStateField[];
  /** §9 fields present in `before` and absent (null) after the event. */
  lost_fields: SessionStateField[];
}

/** Fields compared are §9's eight, in §9's order. `session_id`/`updated_at` are not §9 fields. */
function compare(before: SessionState, after: SessionStateRow): {
  changed: SessionStateField[];
  lost: SessionStateField[];
} {
  const changed: SessionStateField[] = [];
  const lost: SessionStateField[] = [];
  for (const field of SESSION_STATE_FIELDS) {
    const was = before[field];
    const is = after[field];
    if (Array.isArray(was)) {
      const after = Array.isArray(is) ? (is as string[]) : null;
      const same = after !== null && after.length === was.length && was.every((item, index) => item === after[index]);
      if (same) continue;
      // A list that WAS populated and came back EMPTY is a LOSS, not merely a
      // change, and the two are separated for the same reason the scalars are:
      // "the session had two open questions and now reports none" is the one answer
      // guaranteed to mislead a restorer, while "the two files changed" is not a
      // loss at all. An EMPTY list before the event claims nothing, so emptying it
      // later loses nothing either.
      if (was.length > 0 && (after === null || after.length === 0)) {
        lost.push(field);
        continue;
      }
      changed.push(field);
      continue;
    }
    if (was === null || was === undefined) continue; // nothing was claimed, so nothing was lost
    if (is === null) {
      lost.push(field);
      continue;
    }
    if (was !== is) changed.push(field);
  }
  return { changed, lost };
}

/**
 * §9: "Session state должен легко восстанавливаваться после compaction/restart."
 *
 * WHAT THIS FUNCTION IS, PRECISELY: it takes what the caller OBSERVED before the
 * event and asks what the table can still give back after it, and it answers per
 * field. It is not a boolean dressed up as a verdict — `restorable` is a
 * convenience summary, and the useful answers are `present`, `changed_fields` and
 * `lost_fields`.
 *
 * WHY THE COMPARISON IS AGAINST A CALLER-SUPPLIED `before` AND NOT A SNAPSHOT TAKEN
 * INSIDE: a self-taken snapshot would only prove this function can read what it
 * just wrote. The caller hands in the state it had BEFORE the event, which is the
 * only version of the claim that can actually fail.
 *
 * WHAT COMPACTION IS ASSUMED TO DO: nothing to this table. That is the design claim
 * §9 rests on — session state lives in its own table, so it is not part of the
 * conversation a compaction drops. This function therefore does NOT delete, rewrite
 * or "replay" anything: it reads. A caller wanting to also simulate losing the
 * transcript can do that itself; what is measured here is the thing that matters,
 * which is that the row is still whole afterwards.
 *
 * A missing row is `present: false`, not an exception: "this session never wrote
 * state" is an ordinary answer, and this function sits on the restore path.
 */
export function survivesCompaction(
  db: DatabaseSync,
  sessionId: string,
  before: SessionState,
  event: CompactionEvent,
): CompactionOutcome {
  const id = requireSessionId(sessionId, "sessionId");
  if (before === null || typeof before !== "object" || Array.isArray(before)) {
    fail("SESSION_FIELD_INVALID", "survivesCompaction requires the pre-event state object", { field: "before" });
  }
  if (event === null || typeof event !== "object" || typeof event.at !== "string" || event.at.trim() === "") {
    fail("SESSION_FIELD_INVALID", "survivesCompaction requires an event with a non-empty `at` string", {
      field: "event.at",
    });
  }

  const after = readSessionState(db, id);

  if (after === null) {
    return Object.freeze({
      session_id: id,
      at: event.at,
      kind: typeof event.kind === "string" ? event.kind : "compaction",
      present: false,
      restorable: false,
      restored: null,
      written_before_event: false,
      changed_fields: Object.freeze([...SESSION_STATE_FIELDS]) as SessionStateField[],
      lost_fields: Object.freeze([...SESSION_STATE_FIELDS]) as SessionStateField[],
    });
  }

  const { changed, lost } = compare(before, after);
  // `written_before_event` compares the STORED stamp with the event's, so it is a
  // statement about the data. An unparseable `at` answers false rather than
  // throwing: the caller supplied a free-form stamp and this is a durability
  // report, not a validator.
  const storedMs = Date.parse(after.updated_at);
  const eventMs = Date.parse(event.at);

  return Object.freeze({
    session_id: id,
    at: event.at,
    kind: typeof event.kind === "string" ? event.kind : "compaction",
    present: true,
    restorable: lost.length === 0,
    restored: after,
    written_before_event: Number.isFinite(storedMs) && Number.isFinite(eventMs) && storedMs < eventMs,
    changed_fields: Object.freeze(changed) as SessionStateField[],
    lost_fields: Object.freeze(lost) as SessionStateField[],
  });
}