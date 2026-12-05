/**
 * §19 PROMPT OPTIMIZER - a LOCAL A/B store and comparator
 * (SPEC-3.0-CLUSTER.md §4 order 16).
 *
 * WHAT §19 ASKS FOR
 * -----------------
 *   Build your OWN prompt optimisation system. Store: prompt_version, task,
 *   model, provider, output, score, latency, tokens_in, tokens_out, success,
 *   failure_reason. Support A/B comparison of different system prompts /
 *   context strategies. Do NOT rely on an external proprietary prompt optimizer.
 *
 * The prohibition is load-bearing: there is no vendor to call and no vendor to be
 * locked into. So the whole system is arithmetic over rows this repository wrote
 * itself. `compareArms` sorts, averages and compares; there is no model in it and
 * no service behind it.
 *
 * THE HONEST PART: WHAT AN A/B RESULT HERE IS AND IS NOT
 * ------------------------------------------------------
 * This module performs NO SIGNIFICANCE TEST. It has no null hypothesis, no
 * p-value and no confidence interval, and `ARM_STATISTICAL_CONFIDENCE` is the
 * literal string `"none"` on every single result, so no caller can read a number
 * off a comparison and call it a finding.
 *
 * That matters because of the specific failure this design forecloses: a 1-vs-1
 * comparison where arm A scored 0.9 once and arm B scored 0.8 once produces a
 * leader, and reporting "A wins" from that is a false claim dressed as a
 * measurement. So a leader is reported as a leader ON THE RECORDED MEANS, and the
 * returned object carries:
 *
 *   - `verdict`, which is `leader-thin` whenever any arm is under
 *     `ARM_MIN_SAMPLES_PER_ARM` samples. 1-vs-1 lands there by construction.
 *   - `statistical_limitation`, a string that is NEVER empty and is NOT the same
 *     sentence for every result - it names the actual sample sizes it is warning
 *     about. This is the requirement "state the limitation in the returned value,
 *     not only in a comment".
 *   - `confidence: "none"`, a constant.
 *
 * It also detects CONFOUNDING, which is the other way an A/B result lies: if arm A
 * ran on one provider and arm B on another, or on different models, then the
 * difference cannot be attributed to the arm. `confounded` and `confound_notes`
 * say so, and the verdict becomes `leader-confounded`.
 *
 * TOKEN COUNTS ARE ESTIMATES UNLESS DECLARED
 * -------------------------------------------
 * There is no tokenizer here and §25 forbids adding one, so an absent `tokens_in`
 * is filled from `estimateTokens(task)` and an absent `tokens_out` from
 * `estimateTokens(output)`. Each carries its own `tokens_in_source` /
 * `tokens_out_source` of `"declared"` or `"estimated"`, so a stored row can never
 * make an estimate look like a measurement.
 *
 * FAILURES ARE TYPED, MIRRORING `core/cluster-meta.ts`
 * ---------------------------------------------------
 * This is the only module permitted to write `prompt_records`, and it writes it
 * through its own prepared statements. Every rejection is a `BlackBirdError` with
 * a stable code, exactly as `cluster-meta.ts` does it: `PROMPT_DB_ERROR` for
 * anything `node:sqlite` raises (a closed handle, a missing table), and
 * `PROMPT_FIELD_INVALID` / `PROMPT_RECORD_INVALID` for bad input, raised BEFORE
 * any statement runs so a refusal cannot half-write a row. The pre-v3 case is a
 * `PROMPT_DB_ERROR` with `table_absent: true` in `details`, plus
 * {@link isPromptRecordsAvailable} answering `false` - the same two-part shape as
 * `META_DB_ERROR` plus `isClusterMetaAvailable`.
 *
 * THE CLOCK IS A PARAMETER
 * ------------------------
 * `created_at` defaults to `isoTimestamp()` - the wall clock - but it is
 * overridable through `options.now`, which is how `cluster-meta.ts`'s `addLink`
 * does it, and which is what makes the store testable at a fixed instant. No
 * `Date` is read anywhere else in this file, and there is no TTL, no expiry and no
 * retention policy, because §19 asks for none.
 */

import type { DatabaseSync } from "node:sqlite";

import { TOKENIZER_METHOD, estimateTokens } from "../tokenizer.ts";
import { canonicalJson, isoTimestamp } from "../../core/text.ts";
import { BlackBirdError, fail } from "../../core/store.ts";

/* ========================================================================== */
/* the schema surface                                                          */
/* ========================================================================== */

/**
 * `prompt_records` columns, in DDL declaration order.
 *
 * Transcribed from `core/migrate-v3.ts`, which transcribes SPEC §2. The test
 * asserts this array against `PRAGMA table_info(prompt_records)` on a real
 * migrated database, so a schema change cannot silently desynchronise this module
 * from the table it writes.
 */
export const PROMPT_RECORD_COLUMNS = Object.freeze([
  "id",
  "prompt_version",
  "task",
  "model",
  "provider",
  "arm",
  "output",
  "score",
  "latency_ms",
  "tokens_in",
  "tokens_out",
  "success",
  "failure_reason",
  "created_at",
] as const);
export type PromptRecordColumn = (typeof PROMPT_RECORD_COLUMNS)[number];

/**
 * §19's eleven field names mapped to the columns that hold them.
 *
 * §19 writes `latency`; the column is `latency_ms` and this module uses the column
 * name, because the SQL is the contract and two names for one number is a drift
 * waiting to happen. The mapping is exported so the correspondence is checkable
 * rather than asserted in prose. §19 names no `arm`, but the column exists and is
 * what makes an A/B possible, so `arm` is recorded here as a §19-ADDITION rather
 * than smuggled in undeclared.
 */
export const SECTION_19_FIELDS: readonly { readonly field: string; readonly column: string; readonly note: string }[] =
  Object.freeze([
    { field: "prompt_version", column: "prompt_version", note: "§19 verbatim" },
    { field: "task", column: "task", note: "§19 verbatim" },
    { field: "model", column: "model", note: "§19 verbatim" },
    { field: "provider", column: "provider", note: "§19 verbatim" },
    { field: "output", column: "output", note: "§19 verbatim" },
    { field: "score", column: "score", note: "§19 verbatim" },
    { field: "latency", column: "latency_ms", note: "§19 names it `latency`; the column is `latency_ms`" },
    { field: "tokens_in", column: "tokens_in", note: "§19 verbatim" },
    { field: "tokens_out", column: "tokens_out", note: "§19 verbatim" },
    { field: "success", column: "success", note: "§19 verbatim" },
    { field: "failure_reason", column: "failure_reason", note: "§19 verbatim" },
    { field: "arm", column: "arm", note: "§19-ADDITION: not in the §19 list, required for A/B grouping" },
  ]);

/** Typed refusal codes. Namespaced away from `META_*`, which owns the record tables. */
export const PROMPT_STORE_ERROR_CODES = [
  "PROMPT_DB_ERROR",
  "PROMPT_FIELD_INVALID",
  "PROMPT_RECORD_INVALID",
  "PROMPT_FIELD_CORRUPT",
  "PROMPT_INPUT_INVALID",
] as const;
export type PromptStoreErrorCode = (typeof PROMPT_STORE_ERROR_CODES)[number];

/** Whether a token count was MEASURED by the caller or ESTIMATED here. */
export type TokenSource = "declared" | "estimated";

/* ========================================================================== */
/* the record shapes                                                           */
/* ========================================================================== */

/**
 * One stored `prompt_records` row, plus the two provenance flags this module
 * adds. Frozen. `id` is SQLite's `AUTOINCREMENT` value.
 */
export interface PromptRecord {
  readonly id: number;
  readonly prompt_version: string | null;
  readonly task: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly arm: string | null;
  readonly output: string | null;
  readonly score: number | null;
  /** §19's `latency`. Named for the column. */
  readonly latency_ms: number | null;
  readonly tokens_in: number | null;
  readonly tokens_out: number | null;
  readonly success: boolean | null;
  readonly failure_reason: string | null;
  readonly created_at: string;
  /** `"declared"` when the caller supplied the count, `"estimated"` when derived here. */
  readonly tokens_in_source: TokenSource;
  readonly tokens_out_source: TokenSource;
}

/**
 * What {@link recordPromptRun} accepts. Every §19 field is optional except the two
 * that identify the experiment.
 *
 * `prompt_version` and `arm` are REQUIRED because without them rows cannot be
 * grouped and `compareArms` has nothing to compare - and a store that silently
 * accepts unidentifiable rows produces comparisons that are wrong in a way nobody
 * can see. Everything else degrades to `null`.
 */
export interface PromptRunInput {
  /** REQUIRED. Identifies the prompt revision under test. */
  readonly prompt_version: unknown;
  /** REQUIRED. The A/B bucket, e.g. `"system-prompt-v1"` vs `"system-prompt-v2"`. */
  readonly arm: unknown;
  readonly task?: unknown;
  readonly model?: unknown;
  readonly provider?: unknown;
  readonly output?: unknown;
  /** Any finite number. NOT clamped to [0,1]: a grader may legitimately use 0..5 or 0..100. */
  readonly score?: unknown;
  readonly latency_ms?: unknown;
  /** Omit to estimate from `task`. */
  readonly tokens_in?: unknown;
  /** Omit to estimate from `output`. */
  readonly tokens_out?: unknown;
  /** Omit to store NULL, which means "not recorded" and never means "failed". */
  readonly success?: unknown;
  readonly failure_reason?: unknown;
}

/** Optional controls for {@link recordPromptRun}. */
export interface RecordPromptRunOptions {
  /** ISO stamp for `created_at`. Defaults to the wall clock; inject for determinism. */
  readonly now?: string | undefined;
}

/** Optional filter for {@link readPromptRuns}. Omitted fields mean "no restriction". */
export interface PromptRunFilter {
  readonly arm?: string | undefined;
  readonly prompt_version?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly task?: string | undefined;
}

/* ========================================================================== */
/* §23 capability check                                                        */
/* ========================================================================== */

/**
 * Can this connection serve `prompt_records` at all?
 *
 * Asks `sqlite_master` and answers a BOOLEAN - it raises nothing - so it is safe
 * as a precondition on a path that must continue either way (§23). Answers
 * `false` for a database at schema v1 or v2, which is exactly the pre-v3 state a
 * user upgrading from BBDB 2.0 opens.
 *
 * Mirrors `core/cluster-meta.ts`'s `isClusterMetaAvailable` deliberately: one
 * capability probe per side-table owner, both total, both answering a boolean.
 */
export function isPromptRecordsAvailable(db: DatabaseSync): boolean {
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .all("prompt_records") as Array<{ name: string }>;
    return rows.some((row) => String(row["name"]) === "prompt_records");
  } catch {
    // A closed handle raises here. "Cannot ask" is reported as "not available",
    // which is what a caller gating an optional feature wants to know.
    return false;
  }
}

/* ========================================================================== */
/* error plumbing                                                              */
/* ========================================================================== */

/**
 * Convert anything that is not already a `BlackBirdError` into one.
 *
 * This is `core/cluster-meta.ts`'s `wrapDbError`, adapted to this module's codes
 * and with one addition that matters here: `table_absent` is recorded as a
 * BOOLEAN in `details`, not left for a caller to infer from an English message.
 * Measured on this host (node v24.20.0), a handle used after `close()` raises a
 * bare `Error` with `code: 'ERR_INVALID_STATE'`, and a pre-v3 database raises
 * `ERR_SQLITE_ERROR` with "no such table". Two different problems, two different
 * remediations, so they must not collapse into one string.
 */
function wrapDbError(operation: string, error: unknown): never {
  if (error instanceof BlackBirdError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const nativeCode = (error as { code?: unknown } | null)?.["code"];
  fail("PROMPT_DB_ERROR", `${operation} failed: ${message}`, {
    operation,
    cause: message,
    native_code: typeof nativeCode === "string" ? nativeCode : null,
    table_absent: typeof nativeCode === "string" && nativeCode === "ERR_SQLITE_ERROR" && /no such table/i.test(message),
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
/* validators - all run BEFORE any statement                                   */
/* ========================================================================== */

/** Must be a non-empty string: A/B grouping is impossible without it. */
function requireIdentity(value: unknown, field: string): string {
  if (typeof value !== "string") {
    fail("PROMPT_FIELD_INVALID", `${field} must be a string, got ${value === null ? "null" : typeof value}`, { field });
  }
  if (value.trim() === "") {
    fail("PROMPT_FIELD_INVALID", `${field} must not be empty: rows without it cannot be grouped for comparison`, {
      field,
    });
  }
  return value;
}

/** Optional text: absent becomes SQL NULL; a present non-string is a caller bug. */
function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail("PROMPT_FIELD_INVALID", `${field} must be a string or null, got ${typeof value}`, { field });
  }
  return value;
}

/**
 * Optional finite number. NOT clamped: a grader may legitimately score 0..5 or
 * 0..100, and clamping would silently destroy the scale the caller measured on.
 * `compareArms` reports each arm's observed min/max so an incompatible scale
 * between arms stays visible instead of being assumed away.
 */
function optionalFinite(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("PROMPT_FIELD_INVALID", `${field} must be a finite number or null, got ${JSON.stringify(value)}`, { field });
  }
  return value;
}

/** Optional non-negative integer. A latency and a token count are counts. */
function optionalCount(value: unknown, field: string): number | null {
  const n = optionalFinite(value, field);
  if (n === null) return null;
  if (n < 0) {
    fail("PROMPT_FIELD_INVALID", `${field} must not be negative, got ${n}`, { field, value: n });
  }
  return Math.trunc(n);
}

/**
 * `success` as a tri-state BOOLEAN, and the one integrity rule on it.
 *
 * `success === true` together with a non-empty `failure_reason` is
 * self-contradictory - a run cannot have both succeeded and failed - so it is
 * refused before the write. Same intersection discipline
 * `normalizeProvider` applies to `verification.confirmed`, for the same reason: a
 * contradiction must be resolved against the weaker claim, and resolving it
 * silently would put the contradiction in the store where nothing would notice.
 *
 * `success === false` with no reason is ALLOWED. Not every failure has a reason
 * the caller can articulate, and inventing one would be a fabrication.
 */
function optionalSuccess(value: unknown, failureReason: string | null): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    fail("PROMPT_FIELD_INVALID", `success must be a boolean or null, got ${typeof value}`, { field: "success" });
  }
  if (value === true && failureReason !== null && failureReason.trim() !== "") {
    fail(
      "PROMPT_RECORD_INVALID",
      "success is true while failure_reason is also set; a run cannot have both succeeded and failed. Refusing " +
        "rather than storing a contradiction.",
      { field: "success", failure_reason: failureReason },
    );
  }
  return value;
}

/* ========================================================================== */
/* row mapping                                                                 */
/* ========================================================================== */

/** Read a nullable text column. */
function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Read a nullable numeric column.
 *
 * A stored non-numeric value is a defect in the FILE, not in this caller, so it
 * is REFUSED rather than coerced - the same treatment `cluster-meta.ts` gives a
 * corrupt `lifecycle_status`. Coercing it to 0 would let a comparison average a
 * number nobody measured.
 */
function realOrNull(value: unknown, field: string, id: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    fail("PROMPT_FIELD_CORRUPT", `prompt_records row ${String(id)} holds a non-numeric ${field}: ${JSON.stringify(value)}`, {
      id,
      field,
    });
  }
  return n;
}

/**
 * `success` as a boolean, or `null`.
 *
 * SQLite has no boolean, so the column is an INTEGER. A stored value that is
 * neither NULL nor 0/1 is a corrupt row and is refused: `success: 2` must not
 * become `true`.
 */
function successOf(value: unknown, id: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (value === 0) return false;
  if (value === 1) return true;
  fail("PROMPT_FIELD_CORRUPT", `prompt_records row ${String(id)} holds a success that is neither 0 nor 1: ${JSON.stringify(value)}`, {
    id,
    field: "success",
  });
}

function idOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    fail("PROMPT_FIELD_CORRUPT", `prompt_records holds a non-numeric id: ${JSON.stringify(value)}`, { field: "id" });
  }
  return n;
}

/**
 * Map one raw row to a {@link PromptRecord}.
 *
 * The two `*_source` flags are NOT stored columns - the shipped DDL has no room
 * for them. They are recovered on READ from the only evidence available in the
 * row itself: a run whose token counts are exactly what `estimateTokens` would
 * produce from its own `task` / `output` is reported as `"estimated"`, and
 * anything else as `"declared"`. That is an inference, so it is documented as one:
 * a declared count that happens to equal the estimate is reported as estimated.
 * It errs toward the conservative label, which is the right direction - an
 * estimate must never be dressed up as a measurement.
 */
function rowToRecord(row: Record<string, unknown>): PromptRecord {
  const id = idOf(row["id"]);
  const task = text(row["task"]);
  const output = text(row["output"]);
  const tokens_in = realOrNull(row["tokens_in"], "tokens_in", id);
  const tokens_out = realOrNull(row["tokens_out"], "tokens_out", id);
  return Object.freeze({
    id,
    prompt_version: text(row["prompt_version"]),
    task,
    model: text(row["model"]),
    provider: text(row["provider"]),
    arm: text(row["arm"]),
    output,
    score: realOrNull(row["score"], "score", id),
    latency_ms: realOrNull(row["latency_ms"], "latency_ms", id),
    tokens_in,
    tokens_out,
    success: successOf(row["success"], id),
    failure_reason: text(row["failure_reason"]),
    created_at: text(row["created_at"]) ?? "",
    tokens_in_source: matchesEstimate(tokens_in, task) ? "estimated" : "declared",
    tokens_out_source: matchesEstimate(tokens_out, output) ? "estimated" : "declared",
  });
}

/** Is this stored count exactly what the estimator would produce from the text? */
function matchesEstimate(stored: number | null, text: string | null): boolean {
  if (stored === null || text === null) return false;
  return stored === estimateTokens(text);
}

/* ========================================================================== */
/* §19 the store                                                                */
/* ========================================================================== */

/**
 * The one INSERT. Prepared from the column list so the statement and the module
 * cannot disagree about shape.
 */
const INSERT_PROMPT_RECORD = `INSERT INTO prompt_records (
  prompt_version, task, model, provider, arm, output, score, latency_ms,
  tokens_in, tokens_out, success, failure_reason, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * §19 store: write one prompt run and read the row back.
 *
 * Every validator runs FIRST, so a refusal happens before a statement is
 * prepared and cannot leave a partial row. Then the INSERT runs inside a
 * transaction and the row is re-read by its `AUTOINCREMENT` id, so the returned
 * value is what is actually in the file rather than what the caller hoped was
 * written.
 *
 * TOKEN DEGRADATION: an absent `tokens_in` is estimated from `task` and an absent
 * `tokens_out` from `output`, using the project's documented estimator. The
 * source of each is recoverable on read (see {@link rowToRecord}) and neither is
 * ever reported as a measurement.
 *
 * `created_at` defaults to the wall clock and is overridable through
 * `options.now`. That is the only clock read in this file.
 */
export function recordPromptRun(
  db: DatabaseSync,
  input: PromptRunInput,
  options: RecordPromptRunOptions = {},
): PromptRecord {
  if (input === null || typeof input !== "object") {
    fail("PROMPT_INPUT_INVALID", "recordPromptRun requires an input object", { field: "input" });
  }

  const prompt_version = requireIdentity(input.prompt_version, "prompt_version");
  const arm = requireIdentity(input.arm, "arm");
  const task = optionalText(input.task, "task");
  const model = optionalText(input.model, "model");
  const provider = optionalText(input.provider, "provider");
  const output = optionalText(input.output, "output");
  const score = optionalFinite(input.score, "score");
  const latency_ms = optionalCount(input.latency_ms, "latency_ms");
  const failure_reason = optionalText(input.failure_reason, "failure_reason");
  const success = optionalSuccess(input.success, failure_reason);

  // Token accounting: declared when supplied, estimated when absent.
  const declaredIn = input.tokens_in === undefined || input.tokens_in === null ? null : optionalCount(input.tokens_in, "tokens_in");
  const declaredOut = input.tokens_out === undefined || input.tokens_out === null ? null : optionalCount(input.tokens_out, "tokens_out");
  const tokens_in = declaredIn ?? estimateTokens(task ?? "");
  const tokens_out = declaredOut ?? estimateTokens(output ?? "");

  const now = options?.now !== undefined && options.now !== null ? options.now : isoTimestamp();
  if (typeof now !== "string") {
    fail("PROMPT_FIELD_INVALID", `options.now must be a string, got ${typeof now}`, { field: "now" });
  }

  return guarded("recordPromptRun", () => {
    const statement = db.prepare(INSERT_PROMPT_RECORD);
    statement.run(
      prompt_version,
      task,
      model,
      provider,
      arm,
      output,
      score,
      latency_ms,
      tokens_in,
      tokens_out,
      success === null ? null : success ? 1 : 0,
      failure_reason,
      now,
    );
    const inserted = db.prepare(`SELECT ${PROMPT_RECORD_COLUMNS.join(", ")} FROM prompt_records ORDER BY id DESC LIMIT 1`).get() as
      | Record<string, unknown>
      | undefined;
    if (inserted === undefined) {
      fail("PROMPT_DB_ERROR", "recordPromptRun inserted a row but the row could not be read back", { operation: "recordPromptRun" });
    }
    return rowToRecord(inserted);
  });
}

/**
 * Read stored runs, oldest first, with an optional filter.
 *
 * Ordered by `id` rather than `created_at`: `id` is the `AUTOINCREMENT` sequence
 * and is therefore total and gap-stable, whereas two runs may share a
 * `created_at`. A comparison that depends on ordering must not depend on which
 * record a wall clock happened to stamp twice.
 *
 * DEGRADES: a closed handle or a pre-v3 database is a typed `PROMPT_DB_ERROR`
 * from {@link guarded}, never a raw `node:sqlite` error and never a throw of a
 * different shape. An absent filter reads everything.
 */
export function readPromptRuns(db: DatabaseSync, filter: PromptRunFilter = {}): PromptRecord[] {
  const clauses: string[] = [];
  const params: Array<string> = [];
  for (const [column, value] of [
    ["arm", filter?.arm],
    ["prompt_version", filter?.prompt_version],
    ["provider", filter?.provider],
    ["model", filter?.model],
    ["task", filter?.task],
  ] as const) {
    if (value === undefined || value === null) continue;
    clauses.push(`${column} = ?`);
    params.push(value);
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  return guarded("readPromptRuns", () => {
    const rows = db
      .prepare(`SELECT ${PROMPT_RECORD_COLUMNS.join(", ")} FROM prompt_records${where} ORDER BY id`)
      .all(...(params as never[])) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  });
}

/* ========================================================================== */
/* §19 the comparator                                                           */
/* ========================================================================== */

/**
 * The confidence this module can attach to ANY comparison it produces.
 *
 * A constant, exported, and `"none"` - because `compareArms` runs no significance
 * test, computes no p-value and builds no confidence interval. Putting the string
 * on the result makes "what is this worth" a question with a readable answer
 * instead of a field somebody omits.
 */
export const ARM_STATISTICAL_CONFIDENCE = "none";

/**
 * Samples an arm needs before a leader is called `leader-on-recorded-means`
 * instead of `leader-thin`.
 *
 * Five is a THRESHOLD FOR A VERDICT NAME, not a statistical claim: nothing here
 * establishes that five samples are enough to believe a difference, only that
 * fewer than five is too thin to describe one as more than indicative. A caller
 * who disagrees changes this constant.
 */
export const ARM_MIN_SAMPLES_PER_ARM = 5;

/** What the comparison concluded. Closed set. */
export const ARM_VERDICTS = Object.freeze(["no-records", "single-arm", "tie", "leader-thin", "leader-confounded", "leader-on-recorded-means"] as const);
export type ArmVerdict = (typeof ARM_VERDICTS)[number];

/**
 * Dimensions whose disagreement BETWEEN ARMS makes a score difference
 * unattributable to the arm.
 *
 * `prompt_version` is deliberately NOT here: when arm A carries `prompt-v1` and
 * arm B carries `prompt-v2`, that difference IS the treatment under test, and
 * calling the treatment a confound would make every real A/B look invalid. It is
 * reported per arm in {@link ArmSummary.prompt_versions} instead.
 */
export const CONFOUND_DIMENSIONS = Object.freeze(["provider", "model", "task"] as const);
export type ConfoundDimension = (typeof CONFOUND_DIMENSIONS)[number];

/** Aggregates for one arm. Every aggregate is `null` when it cannot be computed. */
export interface ArmSummary {
  readonly arm: string;
  readonly samples: number;
  readonly successes: number;
  readonly failures: number;
  /** `null` when no row recorded `success`. Never 0 for "unknown". */
  readonly success_rate: number | null;
  readonly score_mean: number | null;
  /** Observed range, so an incompatible scale between arms stays visible. */
  readonly score_min: number | null;
  readonly score_max: number | null;
  readonly latency_mean_ms: number | null;
  readonly tokens_in_mean: number | null;
  readonly tokens_out_mean: number | null;
  /** Distinct values seen in this arm, sorted. Makes a mixed arm visible. */
  readonly prompt_versions: readonly string[];
  readonly providers: readonly string[];
  readonly models: readonly string[];
  readonly failure_reasons: readonly string[];
  /** `true` when at least one row's token count is an ESTIMATE rather than a declared count. */
  readonly uses_estimated_tokens: boolean;
  /** `null` when every row recorded a declared count, i.e. this arm is all-declared. */
  readonly declared_token_count: boolean | null;
}

/** The §19 A/B result. Every honesty field is present on every value. */
export interface ArmComparison {
  /** Arm summaries, sorted by arm name in code-unit order. Never input order. */
  readonly arms: readonly ArmSummary[];
  readonly arm_count: number;
  /** `null` for `no-records`, `single-arm` and `tie`. */
  readonly winner: string | null;
  readonly verdict: ArmVerdict;
  /** Leader mean minus runner-up mean, on `decided_by`. `null` when there is no leader. */
  readonly margin: number | null;
  /** Which metric decided it, named. `"none"` when nothing decided it. */
  readonly decided_by: "score-mean" | "success-rate" | "latency-mean" | "tokens-in-mean" | "none";
  /** Whether the arms differ in a way that makes the difference unattributable. */
  readonly confounded: boolean;
  /** One note per confound found. Empty when `confounded` is false. */
  readonly confound_notes: readonly string[];
  /**
   * NEVER EMPTY, and specific to THIS result's sample sizes.
   *
   * This is where the 1-vs-1 limitation is stated in the returned value rather
   * than in a comment: it names the actual counts, names the threshold, and says
   * that no significance test was run.
   */
  readonly statistical_limitation: string;
  /** Always `"none"`. See {@link ARM_STATISTICAL_CONFIDENCE}. */
  readonly confidence: typeof ARM_STATISTICAL_CONFIDENCE;
  /** The estimator's honesty string, because token aggregates appear above. */
  readonly token_method: typeof TOKENIZER_METHOD;
  /** One sentence. Never empty. */
  readonly reason: string;
  readonly notes: readonly string[];
}

/**
 * Mean of a multiset, independent of ARRIVAL ORDER.
 *
 * The samples are sorted before summing, because floating-point addition is not
 * associative: summing the same numbers in a different order can differ in the
 * last bit. Without this, `compareArms` would be deterministic only for a
 * deterministic INPUT ORDER, and the test that shuffles records would fail on a
 * rounding artefact rather than on a real difference. `null` for an empty set,
 * never 0.
 */
function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const value of sorted) sum += value;
  return sum / sorted.length;
}

/** Code-unit comparison. Deliberately NOT `localeCompare`, whose result is locale-dependent. */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Distinct non-empty strings, sorted, for a set of records. */
function distinctOf(records: readonly PromptRecord[], pick: (r: PromptRecord) => string | null): string[] {
  const seen = new Set<string>();
  for (const record of records) {
    const value = pick(record);
    if (value !== null && value !== "") seen.add(value);
  }
  return [...seen].sort(byCodeUnit);
}

/* ========================================================================== */
/* the comparison itself                                                       */
/* ========================================================================== */

/** Aggregate one arm's records. */
function summarize(arm: string, records: readonly PromptRecord[]): ArmSummary {
  const scores = records.map((r) => r.score).filter((v): v is number => v !== null);
  const latencies = records.map((r) => r.latency_ms).filter((v): v is number => v !== null);
  const tokensIn = records.map((r) => r.tokens_in).filter((v): v is number => v !== null);
  const tokensOut = records.map((r) => r.tokens_out).filter((v): v is number => v !== null);
  const successFlags = records.map((r) => r.success);
  const recordedSuccesses = successFlags.filter((v): v is boolean => v !== null);

  const sources = [...records.map((r) => r.tokens_in_source), ...records.map((r) => r.tokens_out_source)];

  return Object.freeze({
    arm,
    samples: records.length,
    successes: recordedSuccesses.filter(Boolean).length,
    failures: recordedSuccesses.filter((v) => v === false).length,
    // `null` when no row recorded success at all: "nobody measured" is not 0%.
    success_rate:
      recordedSuccesses.length === 0 ? null : recordedSuccesses.filter(Boolean).length / recordedSuccesses.length,
    score_mean: meanOf(scores),
    score_min: scores.length === 0 ? null : scores.reduce((a, b) => (b < a ? b : a)),
    score_max: scores.length === 0 ? null : scores.reduce((a, b) => (b > a ? b : a)),
    latency_mean_ms: meanOf(latencies),
    tokens_in_mean: meanOf(tokensIn),
    tokens_out_mean: meanOf(tokensOut),
    prompt_versions: Object.freeze(distinctOf(records, (r) => r.prompt_version)),
    providers: Object.freeze(distinctOf(records, (r) => r.provider)),
    models: Object.freeze(distinctOf(records, (r) => r.model)),
    failure_reasons: Object.freeze(distinctOf(records, (r) => r.failure_reason)),
    uses_estimated_tokens: sources.includes("estimated"),
    declared_token_count: records.length === 0 ? null : sources.every((s) => s === "declared"),
  });
}

/**
 * Rank one aggregate for the leader walk. Returns `null` when the arm has no
 * value for that metric at all.
 *
 * Direction is per metric and NAMED: score and success rate are higher-is-better,
 * latency and input tokens are lower-is-better. Getting that backwards would
 * pick the slower arm as the winner, so the direction lives in the table rather
 * than in a sign convention somebody has to remember.
 */
function metricValue(summary: ArmSummary, metric: ArmComparison["decided_by"]): number | null {
  switch (metric) {
    case "score-mean":
      return summary.score_mean;
    case "success-rate":
      return summary.success_rate;
    case "latency-mean":
      return summary.latency_mean_ms;
    case "tokens-in-mean":
      return summary.tokens_in_mean;
    default:
      return null;
  }
}

/** Lower value wins. Used for latency and tokens; `score`/`success` are negated by the caller. */
function isBetter(candidate: number, incumbent: number, metric: ArmComparison["decided_by"]): boolean {
  const lowerWins = metric === "latency-mean" || metric === "tokens-in-mean";
  return lowerWins ? candidate < incumbent : candidate > incumbent;
}

/** The metric walk, in order. Stops at the first metric that separates the arms. */
const METRIC_ORDER: readonly ArmComparison["decided_by"][] = ["score-mean", "success-rate", "latency-mean", "tokens-in-mean"];

/** Confounds: arms whose value-SETS differ on a dimension cannot be compared on it. */
function findConfounds(arms: readonly ArmSummary[], recordsByArm: ReadonlyMap<string, readonly PromptRecord[]>): string[] {
  const notes: string[] = [];
  for (const dimension of CONFOUND_DIMENSIONS) {
    const groups = new Map<string, string[]>();
    for (const summary of arms) {
      // canonicalJson keeps the group key order-independent while keeping members distinguishable.
      const key = canonicalJson(distinctOf(recordsByArm.get(summary.arm) ?? [], (r) => r[dimension]));
      const bucket = groups.get(key);
      if (bucket === undefined) groups.set(key, [summary.arm]);
      else bucket.push(summary.arm);
    }
    if (groups.size > 1) {
      const detail = [...groups.entries()]
        .map(([key, members]) => members.sort(byCodeUnit).join("+") + " = " + key)
        .sort(byCodeUnit)
        .join("; ");
      notes.push(`arms disagree on ${dimension}: ${detail}`);
    }
  }
  const tokenSources = arms.map((a) => `${a.arm}:${a.uses_estimated_tokens ? "estimated" : "declared"}`).sort(byCodeUnit);
  if (new Set(tokenSources.map((entry) => entry.slice(entry.indexOf(":") + 1))).size > 1) {
    notes.push(
      `token counts come from different instruments across arms (${tokenSources.join(", ")}); a declared count and an ` +
        `estimate are not the same measurement, so any token comparison here mixes instruments`,
    );
  }
  return notes;
}

/** Build the NEVER-EMPTY, result-specific limitation sentence. */
function limitationOf(verdict: ArmVerdict, arms: readonly ArmSummary[], confoundNotes: readonly string[]): string {
  const counts = arms.map((a) => `${a.arm} n=${a.samples}`).join(", ");
  const base =
    `This comparison reports recorded means only. No significance test, p-value or confidence interval was computed, ` +
    `so nothing here establishes that the difference between arms is real. Sample counts: ${counts || "none"}.`;
  if (verdict === "no-records") {
    return `${base} No records were supplied, so no comparison was attempted and no claim is made.`;
  }
  if (verdict === "single-arm") {
    return (
      `${base} Only one arm is present and a comparison needs at least two, so NO WINNER IS REPORTED. One arm alone ` +
      `says nothing about whether its prompt is better than an alternative that was never run.`
    );
  }
  if (verdict === "tie") {
    return (
      `${base} The arms are indistinguishable under the documented metric order and tiebreak, and a tie at this sample ` +
      `size is NOT evidence that the arms are equivalent - it is only an absence of measured difference.`
    );
  }
  const thin = arms.filter((a) => a.samples < ARM_MIN_SAMPLES_PER_ARM).map((a) => `${a.arm} n=${a.samples}`);
  const thinPart =
    thin.length === 0
      ? `Every arm has at least ARM_MIN_SAMPLES_PER_ARM=${ARM_MIN_SAMPLES_PER_ARM} rows, so the leader is reported as ` +
        `the best on the recorded means - which is still not a finding about generalisation to unseen tasks.`
      : `Under ARM_MIN_SAMPLES_PER_ARM=${ARM_MIN_SAMPLES_PER_ARM} (${thin.join(", ")}) the leader is INDICATIVE ONLY. A ` +
        `1-vs-1 result in particular is two observations and cannot distinguish a real prompt improvement from noise, task ` +
        `difficulty or ordering luck.`;
  const confoundPart =
    confoundNotes.length === 0
      ? ""
      : ` Additionally the arms are CONFOUNDED (${confoundNotes.length} note(s) on confound_notes), so a difference cannot be ` +
        `attributed to the arm rather than to the other thing that varied at the same time.`;
  return base + thinPart + confoundPart;
}

/**
 * §19 A/B comparison of prompt arms.
 *
 * DETERMINISTIC: arms are sorted by name in code-unit order, sample sets are
 * sorted before averaging, and the tiebreak chain ends in the arm name. Shuffling
 * the input array produces a byte-identical result, which the test checks.
 *
 * HONEST about sample size, and honestly in the RETURNED VALUE: `verdict` says
 * `leader-thin` for a 1-vs-1, `confidence` is always `"none"`, and
 * `statistical_limitation` names the actual counts rather than repeating a
 * disclaimer nobody reads. It also reports confounding, because the usual way an
 * A/B result lies is not a small sample but a second thing that varied too.
 *
 * Pure: no database, no clock, no randomness. Rows the caller could not have
 * produced through `recordPromptRun` still compare fine, because only the declared
 * fields are read and a missing one becomes `null` rather than a zero.
 */
export function compareArms(records: readonly PromptRecord[]): ArmComparison {
  const list: readonly PromptRecord[] = Array.isArray(records) ? records : [];
  const byArm = new Map<string, PromptRecord[]>();
  for (const record of list) {
    const key = typeof record?.arm === "string" && record.arm !== "" ? record.arm : "<no-arm>";
    const bucket = byArm.get(key);
    if (bucket === undefined) byArm.set(key, [record]);
    else bucket.push(record);
  }
  const armNames = [...byArm.keys()].sort(byCodeUnit);
  const arms: readonly ArmSummary[] = Object.freeze(armNames.map((arm) => summarize(arm, byArm.get(arm) ?? [])));
  const confoundNotes = arms.length > 1 ? Object.freeze(findConfounds(arms, byArm)) : Object.freeze([] as string[]);

  const finish = (
    verdict: ArmVerdict,
    winner: string | null,
    margin: number | null,
    decided_by: ArmComparison["decided_by"],
    reason: string,
    notes: readonly string[] = [],
  ): ArmComparison =>
    Object.freeze({
      arms,
      arm_count: arms.length,
      winner,
      verdict,
      margin,
      decided_by,
      confounded: confoundNotes.length > 0,
      confound_notes: confoundNotes,
      statistical_limitation: limitationOf(verdict, arms, confoundNotes),
      confidence: ARM_STATISTICAL_CONFIDENCE,
      token_method: TOKENIZER_METHOD,
      reason,
      notes: Object.freeze([...notes]),
    });

  if (arms.length === 0) {
    return finish("no-records", null, null, "none", "no records were supplied, so there is nothing to compare and no claim is made");
  }
  if (arms.length === 1) {
    return finish(
      "single-arm",
      null,
      null,
      "none",
      `only one arm (${arms[0]!.arm}, n=${arms[0]!.samples}) is present; a comparison needs at least two, so no winner is reported`,
    );
  }

  // Walk the metric order, stopping at the first metric that actually SEPARATES the arms.
  // A metric every valued arm ties on carries no information, so the walk continues to the next
  // one rather than reporting a tie on a metric that was never in contention.
  let leader = arms[0]!;
  let decided_by: ArmComparison["decided_by"] = "none";
  for (const metric of METRIC_ORDER) {
    const valued = arms.filter((a) => metricValue(a, metric) !== null);
    if (valued.length < 2) continue;
    // Ties carry no information: keep walking rather than reporting a tie on a metric
    // that was never in contention.
    const values = valued.map((a) => metricValue(a, metric)!);
    if (!values.some((v) => v !== values[0])) continue;
    let best = valued[0]!;
    for (const candidate of valued.slice(1)) {
      const candidateValue = metricValue(candidate, metric)!;
      const bestValue = metricValue(best, metric)!;
      // Final tiebreak inside a metric is the arm name, so the walk terminates
      // and is order-independent.
      if (isBetter(candidateValue, bestValue, metric) || (candidateValue === bestValue && byCodeUnit(candidate.arm, best.arm) < 0)) {
        best = candidate;
      }
    }
    leader = best;
    decided_by = metric;
    break;
  }

  if (decided_by === "none") {
    // Either no metric had values for two arms, or every metric tied across them.
    // Either way nothing can be decided, and that is a TIE - never a win for whichever
    // arm happened to come first.
    return finish(
      "tie",
      null,
      null,
      "none",
      `no metric (${METRIC_ORDER.join(", ")}) separated the arms: either no metric has a recorded value for two arms, or all of them tie, so nothing can be decided`,
    );
  }

  // A tie on the deciding metric means no winner, even when a lower metric differs.
  const leaderValue = metricValue(leader, decided_by)!;
  const challengers = arms.filter((a) => a.arm !== leader.arm && metricValue(a, decided_by) !== null);
  const tied = challengers.filter((a) => metricValue(a, decided_by) === leaderValue);
  if (tied.length === challengers.length) {
    return finish(
      "tie",
      null,
      null,
      decided_by,
      `arms ${arms.map((a) => a.arm).join(", ")} are tied on ${decided_by}; no winner is reported because a tie is not a result`,
    );
  }

  const runnerUp = challengers.reduce((best, a) =>
    isBetter(metricValue(best, decided_by)!, metricValue(a, decided_by)!, decided_by) ? best : a,
  );
  const margin = leaderValue - metricValue(runnerUp, decided_by)!;

  const thin = arms.filter((a) => a.samples < ARM_MIN_SAMPLES_PER_ARM);
  const verdict: ArmVerdict =
    confoundNotes.length > 0 ? "leader-confounded" : thin.length > 0 ? "leader-thin" : "leader-on-recorded-means";

  const notes = [
    `decided by ${decided_by}: ${leader.arm} = ${leaderValue} vs ${runnerUp.arm} = ${metricValue(runnerUp, decided_by)}`,
    thin.length > 0
      ? `${thin.length} arm(s) below ARM_MIN_SAMPLES_PER_ARM=${ARM_MIN_SAMPLES_PER_ARM}: ${thin.map((a) => `${a.arm} n=${a.samples}`).join(", ")}`
      : `every arm has at least ${ARM_MIN_SAMPLES_PER_ARM} row(s)`,
    `confidence is "${ARM_STATISTICAL_CONFIDENCE}": no significance test was run`,
  ];
  for (const note of confoundNotes) notes.push(`confound: ${note}`);

  return finish(
    verdict,
    leader.arm,
    decided_by === "latency-mean" || decided_by === "tokens-in-mean" ? -margin : margin,
    decided_by,
    `${leader.arm} leads on ${decided_by} among ${arms.length} arm(s); verdict ${verdict} and confidence ` +
      `"${ARM_STATISTICAL_CONFIDENCE}" - a leader on recorded means, not a proven improvement`,
    notes,
  );
}
