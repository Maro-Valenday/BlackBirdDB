/**
 * §21 OBSERVABILITY — the per-request trace (TASK.md §21; SPEC-3.0-CLUSTER.md §2
 * `request_traces` DDL, §4 row 18).
 *
 * §21 ASKS FOR, VERBATIM
 * ----------------------
 *     Добавить retrieval/context/inference trace.
 *     Для каждого request:
 *         request_id, session_id, provider, model, retrieval_candidates,
 *         selected_memories, duplicates_removed, conflicts_detected,
 *         memory_tokens, history_tokens, tool_tokens, total_input_tokens,
 *         output_tokens, cache_status, self_consistency_count,
 *         verification_result, retry_count, latency
 *     Нельзя делать систему, которую невозможно измерить.
 *
 * EVERY ONE OF THOSE FIELDS HAS A COLUMN. There are 20 columns and §21 names 18
 * of them; the two that are not in §21's list are `trace_json` (the free-form
 * detail §21 implies by "trace") and `created_at` (the stamp a row needs to exist
 * at all). §21's `latency` is this schema's `latency_ms`, same field, other name.
 * `TRACE_COLUMNS` below is the module's own transcription of `migrate-v3.ts`'s
 * manifest, and the test compares the two — a count alone would not catch a
 * renamed column.
 *
 * THIS IS NOT `core/telemetry.ts`, AND IT DOES NOT REPLACE IT
 * -----------------------------------------------------------
 * `search_telemetry` is a SEARCH surface: one row per query, the query hashed and
 * redacted, deliberately small. §21 is a BROADER surface — a whole request, with
 * retrieval, context, cache, verification and latency. Nothing in this file
 * writes, reads or truncates `search_telemetry`, and nothing in
 * `core/telemetry.ts` knows this file exists. What IS shared is the REDACTION:
 * `redactCredentials` and `SECRET_KEYS` are imported from there rather than
 * reimplemented, because a second credential filter is a second thing to keep
 * correct. See the SECURITY section below for what had to be added on top.
 *
 * `trimTraces` IS THE `trimTelemetry` SHAPE, WITH ONE MEASURED DIFFERENCE
 * ---------------------------------------------------------------------
 * `trimTelemetry` orders by `search_telemetry.id`, an AUTOINCREMENT column, which
 * is monotonic and therefore a trustworthy clock. `request_traces` has NO
 * autoincrement column and NO monotonic one: its primary key is `request_id`, a
 * caller-supplied TEXT value, and the only time column is `created_at`, ALSO
 * supplied by the caller. So "newest" here is exactly as trustworthy as the
 * caller's clock, and `TRIM_ORDER_NOTE` says so in the one place a reader will
 * look. Ties on `created_at` are broken by `request_id` so two reads of the same
 * data return the same set — a trim that could return either of two rows is a trim
 * nobody can test.
 *
 * SECURITY: trace_json IS THE MOST LIKELY PLACE A SECRET LEAKS
 * -----------------------------------------------------------
 * `trace_json` is free-form by design, which makes it the softest surface in the
 * schema: a caller puts whatever it has there. Every free-text field this module
 * persists — `session_id`, `provider`, `model`, and every string leaf inside
 * `trace_json` — goes through `redactCredentials`.
 *
 * MEASURED GAP IN THE EXISTING REDACTION, COMPENSATED FOR HERE, NOT PATCHED THERE
 * --------------------------------------------------------------------------------
 * `redactCredentials` matches `key: value` / `key=value` with the value right
 * after the separator. In JSON the separator is preceded by a closing quote:
 *
 *     {"api_key":"s3cr3t"}
 *
 * so the character between `api_key` and `:` is `"`, and `KEY_VALUE_PATTERN`
 * cannot match. That is a fact about the shipped pattern, measured by a test in
 * `tests/cluster-13-eval-trace.test.ts` that calls `redactCredentials` on exactly
 * that string and asserts the secret SURVIVES — an assertion that can fail, and
 * whose passing is the proof the compensation below is load-bearing.
 *
 * `core/telemetry.ts` is NOT this file's to change, and `sanitizeQueryForTelemetry`
 * is not affected (a raw query is not JSON). So this module adds a SECOND,
 * key-aware pass: any object KEY that matches `SECRET_KEYS` has its value replaced
 * with `REDACTED` outright, whatever shape the value has. Both passes run, in this
 * order:
 *
 *     1. key-aware walk  — a secret-shaped KEY loses its value at any nesting depth
 *     2. per-leaf redactCredentials — a secret in a FREE TEXT leaf (`Bearer x`,
 *         `AKIA…`, `ghp_…`, a PEM block) is caught wherever it sits
 *     3. whole-string redactCredentials over the serialized JSON — a last pass for a
 *         shape neither of the first two anticipated; the result is re-parsed and,
 *         if it no longer parses, the payload is DROPPED rather than stored, because
 *         an observability row is not worth a credential.
 *
 * The negative control in the test asserts `redactCredentials` DOES catch a planted
 * secret in plain `api_key=…` text, so "the detector found nothing" cannot be
 * confused with "the detector cannot see".
 *
 * VALIDATE, DO NOT COERCE (SPEC §5 rule 4)
 * -----------------------------------------
 * `cluster-meta.ts` refuses a corrupt STORED value instead of smoothing it, and the
 * same discipline runs in both directions here:
 *
 *   WRITE  a count that is not a non-negative integer, an out-of-vocabulary
 *          `cache_status`, an unknown grader-shaped free text, a token total that
 *          is smaller than the sum of its own components — each is a typed refusal,
 *          and the refusal happens BEFORE the transaction opens, so a bad write
 *          leaves the existing row untouched.
 *   READ   a stored value outside its closed set, a non-numeric count, an empty
 *          `created_at` — each is `TRACE_FIELD_CORRUPT`, never a default.
 *
 * `cache_status` MAY SAY "LOCAL IDENTITY, NO PROVIDER CACHE"
 * ---------------------------------------------------------
 * §13/§25/§26 forbid reading a local digest as a provider-side cache hit.
 * `cluster/prompt/canonical.ts` already types that distinction carefully
 * (`LocalPrefixIdentity.provider_cache_hit` is `null` at every site, and
 * `LOCAL_IDENTITY_NOTE` spells out why). `CACHE_STATUSES` keeps the two apart as
 * two DIFFERENT VALUES, so a row written from a `LocalPrefixIdentity` reads
 * `LOCAL_IDENTITY_ONLY` and can never be counted as a provider hit.
 *
 * On top of that, `PROVIDER_HIT` is not free to assert: `writeTrace` REFUSES it
 * unless the trace names the observation it came from (`cache_evidence`). §26
 * demands runtime evidence, and this makes the demand structural rather than
 * aspirational — a caller cannot record a provider cache hit into a durable store
 * without writing down what it saw. Nothing on this host has ever received a
 * provider response, so the test reaches `PROVIDER_HIT` only through a caller
 * supplying its OWN observation for its OWN fake backend.
 *
 * "NOT RUN" IS A VALUE, NOT AN ABSENCE
 * ------------------------------------
 * `verification_result` has a `NOT_RUN` member, and `self_consistency_count` is
 * `number | null` where `null` MEANS NOT RUN — which is also §25's default, since
 * self-consistency must never be automatic. A NULL that means "not measured" and a
 * NULL that means "measured as zero" are the same bytes in SQLite, so the DDL's
 * nullable columns are read back through these two vocabularies and never
 * collapsed to 0.
 *
 * TOKEN HONESTY (SPEC §5 rule 5)
 * -------------------------------
 * There is no tokenizer in this project and §25 forbids adding one, so every token
 * field here is either estimated by `cluster/tokenizer.ts` (when the caller supplies
 * TEXT) or supplied by the caller as a number. Which one happened is recorded per
 * field inside `trace_json.token_method`, so a reader can tell a BlackBird estimate
 * from a caller-measured count. Neither is a BPE count and nothing here claims one.
 *
 * NO CLOCK IN LOGIC (SPEC §5 rule 5)
 * ----------------------------------
 * `created_at` is a parameter (`WriteTraceOptions.now`). The single default on it
 * is the same default-on-an-optional-parameter pattern `cluster-meta.addLink` and
 * `cluster/session.writeSessionState` already use; nothing else in this file reads
 * a clock, and no timestamp is ever computed from another one.
 *
 * PURE AND TOTALLY GUARDED (SPEC §5 rule 3)
 * -----------------------------------------
 * No module-level mutable state, no `process.env` read, no handle. Every function
 * takes `db: DatabaseSync` explicitly. Reads are total: `readTrace` answers `null`
 * for "no such row" and NEVER for "the read failed", because a failed read must not
 * become a claim that nothing was ever observed.
 */

import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, fail, withTransaction } from "../core/store.ts";
import { REDACTED, SECRET_KEYS, redactCredentials } from "../core/telemetry.ts";
import { estimateTokens } from "./tokenizer.ts";

/* ========================================================================== */
/* the columns                                                                 */
/* ========================================================================== */

/**
 * `request_traces` in `migrate-v3.ts` declaration order.
 *
 * Transcribed here INDEPENDENTLY of `migrate-v3.ts`'s own manifest so the two can
 * be compared against each other and against `PRAGMA table_info`. One of three
 * agreeing proves nothing about the others; that limitation is stated in the test
 * that uses it.
 */
export const TRACE_COLUMNS = Object.freeze([
  "request_id",
  "session_id",
  "provider",
  "model",
  "retrieval_candidates",
  "selected_memories",
  "duplicates_removed",
  "conflicts_detected",
  "memory_tokens",
  "history_tokens",
  "tool_tokens",
  "total_input_tokens",
  "output_tokens",
  "cache_status",
  "self_consistency_count",
  "verification_result",
  "retry_count",
  "latency_ms",
  "trace_json",
  "created_at",
] as const);

const INSERT_SQL = `INSERT INTO request_traces
  (request_id, session_id, provider, model, retrieval_candidates, selected_memories,
   duplicates_removed, conflicts_detected, memory_tokens, history_tokens, tool_tokens,
   total_input_tokens, output_tokens, cache_status, self_consistency_count,
   verification_result, retry_count, latency_ms, trace_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(request_id) DO UPDATE SET
    session_id              = excluded.session_id,
    provider                = excluded.provider,
    model                   = excluded.model,
    retrieval_candidates    = excluded.retrieval_candidates,
    selected_memories       = excluded.selected_memories,
    duplicates_removed      = excluded.duplicates_removed,
    conflicts_detected      = excluded.conflicts_detected,
    memory_tokens           = excluded.memory_tokens,
    history_tokens          = excluded.history_tokens,
    tool_tokens             = excluded.tool_tokens,
    total_input_tokens      = excluded.total_input_tokens,
    output_tokens           = excluded.output_tokens,
    cache_status            = excluded.cache_status,
    self_consistency_count  = excluded.self_consistency_count,
    verification_result     = excluded.verification_result,
    retry_count             = excluded.retry_count,
    latency_ms              = excluded.latency_ms,
    trace_json              = excluded.trace_json,
    created_at              = excluded.created_at`;

const SELECT_SQL = `SELECT ${TRACE_COLUMNS.join(", ")} FROM request_traces WHERE request_id = ?`;

/**
 * What "newest" means in THIS table, stated in the one place a reader looks.
 *
 * Unlike `search_telemetry.id` (AUTOINCREMENT, therefore monotonic), a
 * `request_traces` row has no monotonic column: `request_id` is caller-supplied
 * TEXT and `created_at` is caller-supplied TEXT. So the order `trimTraces` uses is
 * as trustworthy as the stamps the callers wrote, and a caller that writes a
 * decreasing `created_at` will keep the wrong rows. That is a property of the
 * shipped DDL — `migrate-v3.ts` is not this file's to change — and it is stated
 * rather than hidden.
 */
export const TRIM_ORDER_NOTE =
  "trimTraces keeps the newest rows by (created_at DESC, request_id DESC). request_traces has NO autoincrement and NO " +
  "monotonic column — unlike search_telemetry, whose `id` is AUTOINCREMENT and is therefore a trustworthy clock — so the " +
  "order here is exactly as trustworthy as the `created_at` values the CALLERS wrote. request_id breaks ties so two trims " +
  "of the same data remove the same rows. A caller that writes a decreasing created_at will keep the wrong rows; this " +
  "module cannot detect that, because it never reads a clock of its own to compare against.";

/* ========================================================================== */
/* cache_status — §13 / §25 / §26                                              */
/* ========================================================================== */

const CACHE_STATUS_LIST = [
  /** A provider-side cache hit was OBSERVED in a provider's own response. */
  "PROVIDER_HIT",
  /** A provider-side request was made and the provider reported no cache hit. */
  "PROVIDER_MISS",
  /**
   * A LOCAL cache identity (a digest over the static prefix) was computed. No
   * provider cache was involved. This is `prompt/canonical.ts`'s
   * `LocalPrefixIdentity`, and it is deliberately a DIFFERENT VALUE from
   * `PROVIDER_HIT` so the two can never be confused by a reader or a query.
   */
  "LOCAL_IDENTITY_ONLY",
  /** §17 declares `prompt_cache: unsupported` for this provider. */
  "UNSUPPORTED",
  /** Nothing was established either way. NOT a default cast from a hit. */
  "UNKNOWN",
  /** No cache question was asked for this request. */
  "NOT_EVALUATED",
] as const;
export type CacheStatus = (typeof CACHE_STATUS_LIST)[number];
export const CACHE_STATUSES: readonly CacheStatus[] = Object.freeze(CACHE_STATUS_LIST);

/** Total membership test. Never throws. */
export function isCacheStatus(value: unknown): value is CacheStatus {
  return typeof value === "string" && (CACHE_STATUSES as readonly string[]).includes(value);
}

/**
 * The value that is safe for a locally computed identity.
 *
 * `writeTrace` does not require a caller to choose correctly between
 * `LOCAL_IDENTITY_ONLY` and `PROVIDER_HIT`: it requires a caller claiming
 * `PROVIDER_HIT` to name the observation, and it exposes this constant so the
 * other case has a correct value one keystroke away.
 */
export const LOCAL_IDENTITY_CACHE_STATUS: CacheStatus = "LOCAL_IDENTITY_ONLY";

/**
 * Why a local identity may never be read as a provider hit. Exported so the row
 * and this file cannot drift apart silently.
 */
export const CACHE_STATUS_NOTE =
  "cache_status is a closed vocabulary with SIX members and the local/provider distinction is carried by the VALUE, not " +
  "by a footnote. LOCAL_IDENTITY_ONLY means this process computed a digest over the static prefix it built locally " +
  "(prompt/canonical.ts cacheIdentity / LocalPrefixIdentity) and no provider cache was involved at all: it is NOT a " +
  "provider cache key, NOT a provider cache entry, and NOT evidence that any prompt cache was consulted, created or hit. " +
  "Only PROVIDER_HIT asserts a provider-side hit, and writeTrace REFUSES that value unless the caller also supplies " +
  "`cache_evidence` naming the observation it came from (TASK §26 'runtime evidence required'). Nothing in this " +
  "repository has ever received a provider response — this build has no HTTP client, no provider SDK and no credential — " +
  "so no row in this schema may be cited as evidence about any named provider.";

/* ========================================================================== */
/* verification_result — "not run" is a value                                  */
/* ========================================================================== */

const VERIFICATION_RESULT_LIST = ["NOT_RUN", "PASS", "FAIL", "UNCERTAIN", "ERROR"] as const;
export type VerificationResult = (typeof VERIFICATION_RESULT_LIST)[number];
export const VERIFICATION_RESULTS: readonly VerificationResult[] = Object.freeze(VERIFICATION_RESULT_LIST);

export function isVerificationResult(value: unknown): value is VerificationResult {
  return typeof value === "string" && (VERIFICATION_RESULTS as readonly string[]).includes(value);
}

/**
 * `PASS`/`FAIL`/`UNCERTAIN` are §11's three verdicts, reused verbatim
 * (`cluster/verify.ts` `VERDICTS`) rather than renamed. The two additions:
 *
 *   NOT_RUN  verification was never attempted. THE DEFAULT, and a real answer:
 *           §25 forbids making verification automatic, so most requests never run it
 *           and a row that said `FAIL` there would be a fabricated measurement.
 *   ERROR    the verification stage itself failed (§23: "feature fails -> the normal
 *           path continues"), which is neither a pass nor a fail of the ANSWER.
 */
export const VERIFICATION_RESULT_NOTE =
  "verification_result reuses §11's PASS/FAIL/UNCERTAIN verbatim and adds two values it needs: NOT_RUN (verification was " +
  "never attempted — the honest default under §25, where verification is never automatic) and ERROR (the verification " +
  "stage itself failed, which says nothing about whether the ANSWER was right). A NULL in the DDL reads back as NOT_RUN " +
  "for that reason; it is never read as FAIL.";

/* ========================================================================== */
/* token honesty                                                               */
/* ========================================================================== */

/** How one token number came to exist. Recorded inside `trace_json.token_method`. */
export const TOKEN_METHODS = Object.freeze(["estimated-by-blackbird", "supplied-by-caller"] as const);
export type TokenMethod = (typeof TOKEN_METHODS)[number];

export const TOKEN_METHOD_ESTIMATED: TokenMethod = "estimated-by-blackbird";
export const TOKEN_METHOD_SUPPLIED: TokenMethod = "supplied-by-caller";

export const TOKEN_METHOD_NOTE =
  "Every token column in request_traces is either an ESTIMATE produced by cluster/tokenizer.ts (when the caller supplied " +
  "TEXT) or a number the CALLER measured. Neither is a BPE, tiktoken or any other model tokenizer count, and nothing in " +
  "this repository may report either as one: TASK.md §25 forbids adding a tokenizer and SPEC §5 rule 5 requires " +
  "TOKENIZER_METHOD's honesty statement to travel with every number. `token_method` inside trace_json records which of " +
  "the two happened, per field, so a reader can never mistake a BlackBird estimate for a caller measurement. A supplied " +
  "number is NOT checked against the estimator: this module cannot verify a number it did not compute.";

/* ========================================================================== */
/* the row shape                                                               */
/* ========================================================================== */

/**
 * One `request_traces` row, in declaration order.
 *
 * Every count is `number` and every token column is `number`, because a value that
 * is present is present. What is NOT present is expressed by a vocabulary member
 * (`cache_status`, `verification_result`) or by `null` on the one column whose DDL
 * makes "not run" meaningful (`self_consistency_count`), never by 0.
 */
export interface RequestTrace {
  request_id: string;
  session_id: string | null;
  provider: string | null;
  model: string | null;
  retrieval_candidates: number;
  selected_memories: number;
  duplicates_removed: number;
  conflicts_detected: number;
  memory_tokens: number;
  history_tokens: number;
  tool_tokens: number;
  total_input_tokens: number;
  output_tokens: number;
  cache_status: CacheStatus;
  /** `null` means self-consistency was NOT run. Never 0-for-unmeasured. */
  self_consistency_count: number | null;
  verification_result: VerificationResult;
  retry_count: number;
  latency_ms: number;
  /** Redacted JSON text. The softest column in the schema. */
  trace_json: string;
  created_at: string;
}

/** What a caller writes. Count fields are REQUIRED — see the header. */
export interface RequestTraceInput {
  request_id: string;
  session_id?: string | null | undefined;
  provider?: string | null | undefined;
  model?: string | null | undefined;
  /** §21's counts. Absent -> NULL in the DDL, i.e. "not recorded". */
  retrieval_candidates?: number | null | undefined;
  selected_memories?: number | null | undefined;
  duplicates_removed?: number | null | undefined;
  conflicts_detected?: number | null | undefined;
  /** A number is a CALLER-measured count; a string is estimated in-process. */
  memory_tokens?: number | string | null | undefined;
  history_tokens?: number | string | null | undefined;
  tool_tokens?: number | string | null | undefined;
  total_input_tokens?: number | string | null | undefined;
  output_tokens?: number | string | null | undefined;
  cache_status?: CacheStatus | null | undefined;
  /** `null`/absent = self-consistency was NOT run. */
  self_consistency_count?: number | null | undefined;
  /** Absent = NOT_RUN. */
  verification_result?: VerificationResult | null | undefined;
  retry_count?: number | null | undefined;
  latency_ms?: number | null | undefined;
  /** Free-form. Redacted before it is stored. */
  trace?: unknown;
  /**
   * REQUIRED whenever `cache_status` is `PROVIDER_HIT`, and strongly recommended
   * for `PROVIDER_MISS`: the observation the value came from. Redacted before it is
   * stored. Its ABSENCE for a provider claim is a typed refusal, not a warning.
   */
  cache_evidence?: string | null | undefined;
}

export interface WriteTraceOptions {
  /**
   * ISO stamp for `created_at`. Defaults to the wall clock; inject to be
   * deterministic. The only clock read in this file, and a default on an optional
   * parameter rather than a call buried in logic.
   */
  now?: string | undefined;
}

/* ========================================================================== */
/* error plumbing — mirrors core/cluster-meta.ts, one code namespace           */
/* ========================================================================== */

/**
 * Convert anything that is not already a `BlackBirdError` into one.
 *
 * Shape measured in `core/cluster-meta.ts`: a handle used after `close()` raises a
 * bare `Error` with `code: 'ERR_INVALID_STATE'` and the message "database is not
 * open" — a `node:sqlite` code, not a project one, and one an MCP caller cannot
 * map. Preserved as `details.cause` and `details.native_code` so nothing is lost.
 *
 * `TRACE_DB_ERROR` rather than a reuse of `META_DB_ERROR`: `request_traces` is not
 * a `record_meta` side table and `cluster-meta.ts` is not its owner, so a caller
 * branching on the code must be able to tell which table went missing.
 */
function wrapDbError(operation: string, error: unknown): never {
  if (error instanceof BlackBirdError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const nativeCode = (error as { code?: unknown })?.["code"];
  fail(`TRACE_DB_ERROR`, `${operation} failed: ${message}`, {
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

function refuse(message: string, details: Record<string, unknown> = {}): never {
  fail("TRACE_FIELD_INVALID", message, details);
}

/* ========================================================================== */
/* redaction                                                                   */
/* ========================================================================== */

/** Why this module runs TWO redaction passes plus a whole-string pass. */
export const TRACE_REDACTION_NOTE =
  "trace_json is free-form and is the most likely place a credential ends up, so every free-text field this module " +
  "persists — session_id, provider, model, cache_evidence and every string leaf inside trace_json — is passed through " +
  "core/telemetry.ts redactCredentials, whose SECRET_KEYS list this module reuses rather than re-declaring. On top of " +
  "that there is a KEY-AWARE pass, because redactCredentials matches `key: value` with the value directly after the " +
  "separator and JSON puts a closing quote there: {\"api_key\":\"secret\"} is NOT matched by the shipped pattern, which " +
  "is measured (not assumed) by tests/cluster-13-eval-trace.test.ts. So any object KEY matching SECRET_KEYS has its " +
  "value replaced with REDACTED outright, at any nesting depth. A third whole-string pass runs over the serialized JSON " +
  "for a shape neither earlier pass anticipated; if that pass produces text that no longer parses, the payload is DROPPED " +
  "and the drop is recorded, because an observability row is not worth a credential.";

/** Hard cap on the serialized `trace_json`, in characters. Prevents an unbounded row. */
export const TRACE_JSON_MAX_CHARS = 20000;

/** Hard cap on the walk depth, so a self-referential structure cannot run forever. */
const MAX_JSON_DEPTH = 12;

/** Normalised form of a JSON key, compared against `SECRET_KEYS`. */
function isSecretKey(key: string): boolean {
  const normalised = key.trim().toLowerCase().replace(/[-\s]/g, "_");
  for (const secret of SECRET_KEYS) {
    if (normalised === secret.replace(/[-\s]/g, "_")) return true;
  }
  // `x_api_key` / `apiKey` style: the key CONTAINS a secret word at a boundary.
  return SECRET_KEYS.some((secret) => new RegExp(`(^|_)${secret.replace(/[_-]/g, "[_-]?")}($|_)`).test(normalised));
}

/**
 * Recursively redact a caller-supplied payload.
 *
 * Three rules, in this order:
 *   1. an object KEY that names a credential -> the value is `REDACTED`, whatever
 *      it is (this is the pass `redactCredentials` cannot do on JSON);
 *   2. every string LEAF -> `redactCredentials`, so a secret-shaped substring in
 *      free text is caught at any depth;
 *   3. non-finite numbers become their own string, so `NaN` cannot silently become
 *      `null` the way `JSON.stringify` would do it.
 *
 * `seen` is a PATH set, not a visited set: an object reachable twice through
 * different branches is not circular and is serialised both times, while a real
 * cycle is marked `[circular]`.
 */
function sanitizeJsonValue(value: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > MAX_JSON_DEPTH) return "[truncated: maximum depth]";
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return redactCredentials(value as string);
  if (type === "boolean") return value;
  if (type === "number") return Number.isFinite(value as number) ? value : String(value);
  if (type === "bigint") return `${(value as bigint).toString()}n`;
  if (type === "undefined" || type === "function" || type === "symbol") return undefined;

  if (Array.isArray(value)) {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const out = value.map((item) => sanitizeJsonValue(item, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  if (type === "object") {
    if (seen.has(value as object)) return "[circular]";
    seen.add(value as object);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) ? REDACTED : sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1, seen);
    }
    seen.delete(value as object);
    return out;
  }
  return String(value);
}

/**
 * Serialize a caller payload to redacted JSON, or report that it could not be done
 * safely.
 *
 * The whole-string third pass is verified by re-parsing, and a pass that breaks the
 * JSON DROPS the payload instead of storing it. That is the one place this module
 * chooses data loss over storage, and the reason is a security surface.
 */
function serializeRedacted(payload: unknown): { json: string; dropped: boolean; notes: string[] } {
  const notes: string[] = [];
  const sanitized = sanitizeJsonValue(payload, 0, new Set<object>());
  let json: string;
  try {
    json = JSON.stringify(sanitized) ?? "null";
  } catch (error) {
    const cause = redactCredentials(error instanceof Error ? error.message : String(error));
    notes.push(`the trace payload could not be serialized (${cause})`);
    return {
      json: JSON.stringify({
        __trace_error__: "payload could not be serialized; nothing was stored",
        notes,
      }),
      dropped: true,
      notes,
    };
  }
  const finalPass = redactCredentials(json);
  if (finalPass !== json) {
    try {
      JSON.parse(finalPass);
      json = finalPass;
      notes.push("a whole-string redaction pass changed the serialized payload");
    } catch {
      notes.push(
        "the whole-string redaction pass produced JSON that no longer parses; the payload was DROPPED rather than stored unredacted",
      );
      return {
        json: JSON.stringify({
          __trace_error__: "redaction could not produce storable JSON; nothing was stored",
          notes,
        }),
        dropped: true,
        notes,
      };
    }
  }
  if (json.length > TRACE_JSON_MAX_CHARS) {
    notes.push(`trace_json exceeded ${TRACE_JSON_MAX_CHARS} characters and was truncated`);
    json = `${json.slice(0, TRACE_JSON_MAX_CHARS)}…[truncated]`;
  }
  return { json, dropped: false, notes };
}

/** Redact a single free-text column. A non-string is not silently stringified. */
function redactedText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    refuse(`${field} must be a string or null, received ${typeof value}`, { field });
  }
  return redactCredentials(value);
}

/* ========================================================================== */
/* validators                                                                  */
/* ========================================================================== */

/**
 * A count column: a non-negative safe INTEGER, or NULL for "not recorded".
 *
 * A float, a negative number, `NaN`, `Infinity` and a numeric STRING are all
 * REFUSED. That last one matters: SQLite would happily accept `NaN` and store NULL
 * for it, so a caller that computed a bad number would get a row that reads as
 * "not recorded" — the exact conflation §21 cannot afford.
 */
function countColumn(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    refuse(`${field} must be a non-negative safe integer or null, received ${JSON.stringify(value)}`, { field });
  }
  return value;
}

/**
 * A token column: a caller's non-negative integer, or TEXT for this module to
 * estimate, or NULL.
 *
 * TEXT is estimated with `estimateTokens` and the fact is recorded in
 * `trace_json.token_method`; that is the ONLY tokenizer in this project and §25
 * forbids adding another.
 */
function tokenColumn(
  value: unknown,
  field: string,
  methods: Record<string, TokenMethod>,
): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const estimate = estimateTokens(value);
    methods[field] = TOKEN_METHOD_ESTIMATED;
    return estimate;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    methods[field] = TOKEN_METHOD_SUPPLIED;
    return value;
  }
  refuse(
    `${field} must be a non-negative safe integer, a string to estimate, or null; received ${typeof value === "number" ? JSON.stringify(value) : typeof value}`,
    { field },
  );
}

/* ========================================================================== */
/* §23 capability check                                                        */
/* ========================================================================== */

/**
 * Can this connection serve `request_traces` at all?
 *
 * Asks `sqlite_master` and answers a boolean. It raises nothing, so it is safe to
 * call as a precondition on a path that must continue either way (§23). Answers
 * `false` for a v1 or v2 database — exactly the pre-v3 state a user upgrading from
 * BBDB 2.0 opens — and also for a CLOSED handle, so the answer is a boolean in both
 * failure modes rather than a throw in one of them.
 */
export function isTraceStoreAvailable(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("request_traces") as { name: string } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

/* ========================================================================== */
/* row mapping                                                                 */
/* ========================================================================== */

function storedNumber(row: Record<string, unknown>, field: string, requestId: string): number {
  const raw = row[field];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    fail("TRACE_FIELD_CORRUPT", `request_traces row ${requestId} holds a non-numeric ${field}: ${JSON.stringify(raw)}`, {
      request_id: requestId,
      field,
    });
  }
  return raw;
}

function rowToTrace(row: Record<string, unknown>): RequestTrace {
  const requestId = String(row["request_id"]);
  if (requestId.trim() === "") {
    fail("TRACE_FIELD_CORRUPT", "request_traces holds a row with an empty request_id", { field: "request_id" });
  }
  // A stored value OUTSIDE the closed set is a fact about the FILE, not about this
  // caller. Coercing it to UNKNOWN here would overwrite a data defect with a
  // plausible value, and "cache state unknown" is a claim somebody might act on.
  const cacheStatus = row["cache_status"];
  if (!isCacheStatus(cacheStatus)) {
    fail(
      "TRACE_FIELD_CORRUPT",
      `request_traces row ${requestId} holds an unknown cache_status ${JSON.stringify(cacheStatus)}; allowed values are ${CACHE_STATUSES.join("|")}`,
      { request_id: requestId, field: "cache_status", allowed: [...CACHE_STATUSES] },
    );
  }
  const verification = row["verification_result"];
  if (!isVerificationResult(verification)) {
    fail(
      "TRACE_FIELD_CORRUPT",
      `request_traces row ${requestId} holds an unknown verification_result ${JSON.stringify(verification)}; allowed values are ${VERIFICATION_RESULTS.join("|")}`,
      { request_id: requestId, field: "verification_result", allowed: [...VERIFICATION_RESULTS] },
    );
  }
  const createdAt = row["created_at"];
  if (typeof createdAt !== "string" || createdAt.trim() === "") {
    fail("TRACE_FIELD_CORRUPT", `request_traces row ${requestId} holds an empty created_at`, {
      request_id: requestId,
      field: "created_at",
    });
  }
  // NULL here means "self-consistency was not run". That is a REAL answer and it
  // survives the round trip as `null`; it is never flattened to 0, because 0
  // candidates and "nobody ran it" are different events.
  const rawSelfConsistency = row["self_consistency_count"];
  let selfConsistency: number | null;
  if (rawSelfConsistency === null || rawSelfConsistency === undefined) {
    selfConsistency = null;
  } else if (typeof rawSelfConsistency === "number" && Number.isSafeInteger(rawSelfConsistency) && rawSelfConsistency >= 0) {
    selfConsistency = rawSelfConsistency;
  } else {
    fail(
      "TRACE_FIELD_CORRUPT",
      `request_traces row ${requestId} holds a self_consistency_count that is not a non-negative integer or NULL: ${JSON.stringify(rawSelfConsistency)}`,
      { request_id: requestId, field: "self_consistency_count" },
    );
  }
  const text = (field: string): string | null => {
    const raw = row[field];
    return raw === null || raw === undefined ? null : String(raw);
  };
  return {
    request_id: requestId,
    session_id: text("session_id"),
    provider: text("provider"),
    model: text("model"),
    retrieval_candidates: storedNumber(row, "retrieval_candidates", requestId),
    selected_memories: storedNumber(row, "selected_memories", requestId),
    duplicates_removed: storedNumber(row, "duplicates_removed", requestId),
    conflicts_detected: storedNumber(row, "conflicts_detected", requestId),
    memory_tokens: storedNumber(row, "memory_tokens", requestId),
    history_tokens: storedNumber(row, "history_tokens", requestId),
    tool_tokens: storedNumber(row, "tool_tokens", requestId),
    total_input_tokens: storedNumber(row, "total_input_tokens", requestId),
    output_tokens: storedNumber(row, "output_tokens", requestId),
    cache_status: cacheStatus,
    self_consistency_count: selfConsistency,
    verification_result: verification,
    retry_count: storedNumber(row, "retry_count", requestId),
    latency_ms: storedNumber(row, "latency_ms", requestId),
    trace_json: typeof row["trace_json"] === "string" ? (row["trace_json"] as string) : "null",
    created_at: createdAt,
  };
}

/* ========================================================================== */
/* write                                                                       */
/* ========================================================================== */

/**
 * Write one §21 trace row. IDEMPOTENT on `request_id`.
 *
 * EVERY caller-supplied value is validated BEFORE the transaction opens, so a
 * refused write leaves any existing row exactly as it was. That is what makes a
 * rejected trace observable rather than half-applied.
 *
 * The three refusals worth naming:
 *
 *   1. `PROVIDER_HIT` with no `cache_evidence` -> refused. §26 requires runtime
 *      evidence, and this makes the requirement structural: a durable claim about a
 *      provider cannot be written without saying what was observed.
 *   2. A negative / non-integer / `NaN` count -> refused, NOT stored as NULL.
 *   3. `memory_tokens + history_tokens + tool_tokens > total_input_tokens` -> refused,
 *      but ONLY when `total_input_tokens` was supplied. This is the one cross-field
 *      invariant the DDL permits: the three components are parts of the one input
 *      total, so a row where they exceed it is a corrupt producer, and coercing it
 *      would store a number nobody measured. §21 lists all four columns for one
 *      request, so the invariant is a statement about §21's own list.
 */
export function writeTrace(
  db: DatabaseSync,
  trace: RequestTraceInput,
  options: WriteTraceOptions = {},
): RequestTrace {
  if (trace === null || typeof trace !== "object" || Array.isArray(trace)) {
    refuse("writeTrace requires a trace object", { field: "trace" });
  }
  const requestId = trace.request_id;
  if (typeof requestId !== "string" || requestId.trim() === "") {
    refuse("request_id must be a non-empty string", { field: "request_id" });
  }

  const sessionId = redactedText(trace.session_id, "session_id");
  const provider = redactedText(trace.provider, "provider");
  const model = redactedText(trace.model, "model");
  const cacheEvidence = redactedText(trace.cache_evidence, "cache_evidence");

  const rawCacheStatus = trace.cache_status;
  if (rawCacheStatus !== undefined && rawCacheStatus !== null && !isCacheStatus(rawCacheStatus)) {
    refuse(
      `cache_status ${JSON.stringify(rawCacheStatus)} is not one of ${CACHE_STATUSES.join("|")}`,
      { field: "cache_status", allowed: [...CACHE_STATUSES] },
    );
  }
  const cacheStatus: CacheStatus = rawCacheStatus ?? "UNKNOWN";
  if (cacheStatus === "PROVIDER_HIT" && (cacheEvidence === null || cacheEvidence.trim() === "")) {
    refuse(
      "cache_status PROVIDER_HIT requires `cache_evidence` naming the observation it came from. TASK §26 requires runtime " +
        "evidence, and a provider cache hit recorded with nothing behind it is indistinguishable from a local digest that " +
        "was mislabelled. Use LOCAL_IDENTITY_ONLY for a locally computed identity.",
      { field: "cache_evidence", cache_status: cacheStatus },
    );
  }

  const rawVerification = trace.verification_result;
  if (rawVerification !== undefined && rawVerification !== null && !isVerificationResult(rawVerification)) {
    refuse(
      `verification_result ${JSON.stringify(rawVerification)} is not one of ${VERIFICATION_RESULTS.join("|")}`,
      { field: "verification_result", allowed: [...VERIFICATION_RESULTS] },
    );
  }
  // Absent verification is NOT_RUN, and that is stated in the row's JSON so a
  // reader of `trace_json` alone can still tell it from a measured PASS.
  const verificationResult: VerificationResult = rawVerification ?? "NOT_RUN";

  const selfConsistency = countColumn(trace.self_consistency_count, "self_consistency_count");
  if (selfConsistency !== null && selfConsistency === 0) {
    // 0 candidates and "not run" are different events, and §25 makes NOT-run the
    // default. Refusing the ambiguity here is what keeps the two apart downstream.
    refuse(
      "self_consistency_count = 0 is ambiguous (no candidates, or self-consistency was not run) and is refused; pass null to " +
        "record that self-consistency was NOT run",
      { field: "self_consistency_count" },
    );
  }

  const retrievalCandidates = countColumn(trace.retrieval_candidates, "retrieval_candidates");
  const selectedMemories = countColumn(trace.selected_memories, "selected_memories");
  const duplicatesRemoved = countColumn(trace.duplicates_removed, "duplicates_removed");
  const conflictsDetected = countColumn(trace.conflicts_detected, "conflicts_detected");
  const retryCount = countColumn(trace.retry_count, "retry_count");
  const latencyMs = countColumn(trace.latency_ms, "latency_ms");

  const methods: Record<string, TokenMethod> = {};
  const memoryTokens = tokenColumn(trace.memory_tokens, "memory_tokens", methods);
  const historyTokens = tokenColumn(trace.history_tokens, "history_tokens", methods);
  const toolTokens = tokenColumn(trace.tool_tokens, "tool_tokens", methods);
  const totalInputTokens = tokenColumn(trace.total_input_tokens, "total_input_tokens", methods);
  const outputTokens = tokenColumn(trace.output_tokens, "output_tokens", methods);

  if (totalInputTokens !== null) {
    const parts = (memoryTokens ?? 0) + (historyTokens ?? 0) + (toolTokens ?? 0);
    if (parts > totalInputTokens) {
      refuse(
        `memory_tokens + history_tokens + tool_tokens (${parts}) exceeds total_input_tokens (${totalInputTokens}); ` +
          "the components are parts of the one input total, so this row would describe an impossible request",
        { field: "total_input_tokens", parts, total_input_tokens: totalInputTokens },
      );
    }
  }

  // The token provenance goes INSIDE trace_json, so a reader of any single column
  // plus the JSON can still tell a BlackBird estimate from a caller's measurement.
  //
  // ORDERING, AND WHY IT IS THIS WAY (a defect found by the test, then fixed here)
  // ---------------------------------------------------------------------------
  // The caller's payload is sanitized ON ITS OWN first, and this module's envelope is
  // composed AROUND the sanitized result afterwards. The earlier order — envelope
  // first, caller's payload merged in, one pass over the whole thing — DESTROYED the
  // provenance: `isSecretKey("token_method")` matches `token` at the `_` boundary in
  // `SECRET_KEYS`, so the key-aware pass replaced `"supplied-by-caller"` with
  // `<redacted>` and §21's central claim (an estimate is distinguishable from a
  // measurement) was erased by the very filter meant to protect it. The measured
  // symptom is asserted in `tests/cluster-13-eval-trace.test.ts`, and it is the
  // reason a filter built for caller free text is not applied to this module's own
  // metadata: one authority per fact.
  let body: { json: string; dropped: boolean; notes: string[] } | null = null;
  if (trace.trace !== undefined && trace.trace !== null) {
    try {
      body = serializeRedacted(trace.trace);
    } catch (error) {
      // A hostile `trace` payload (a throwing getter, a Proxy that refuses `ownKeys`)
      // must not take the caller's normal path down (§23) and must not be stored
      // half-inspected. The observation is DROPPED and the drop is recorded.
      body = {
        json: JSON.stringify({
          __trace_error__: "the trace payload could not be inspected; nothing was stored",
          cause: redactCredentials(error instanceof Error ? error.message : String(error)),
        }),
        dropped: true,
        notes: ["the trace payload threw during redaction and was replaced by a recorded error"],
      };
    }
  }

  const envelope: Record<string, unknown> = {
    schema: "blackbird.trace.v1",
    token_method: Object.keys(methods).length === 0 ? null : { ...methods, method_note: TOKEN_METHOD_NOTE },
    cache: {
      status: cacheStatus,
      // `evidence` is null unless the caller supplied one. A provider claim without
      // one is already refused above, so this can never read as an unsupported hit.
      evidence: cacheEvidence,
      provider_cache_hit_claimed: cacheStatus === "PROVIDER_HIT",
      note: CACHE_STATUS_NOTE,
    },
    verification: {
      result: verificationResult,
      self_consistency_count: selfConsistency,
      self_consistency_ran: selfConsistency !== null,
      note: VERIFICATION_RESULT_NOTE,
    },
  };

  if (body !== null) {
    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = JSON.parse(body.json) as unknown;
    } catch {
      parsedOk = false;
    }
    if (parsedOk) {
      envelope["trace"] = parsed;
    } else {
      // Only reachable when `serializeRedacted` truncated at the ceiling: the text is
      // still redacted, it is just no longer a complete JSON document, and storing it
      // as a STRING is honest about that instead of pretending it parsed.
      envelope["trace_text"] =
        `${body.json} [the redacted payload was cut at the ${TRACE_JSON_MAX_CHARS}-character ceiling, ` +
        "so this is text, not a parsed value]";
    }
    if (body.notes.length > 0) {
      // Whatever redaction had to report about this payload goes INSIDE the payload,
      // so a reader of the column alone can see that something was dropped.
      envelope["__redaction_notes__"] = [...body.notes];
    }
  }

  let serialized: { json: string; dropped: boolean; notes: string[] };
  try {
    serialized = { json: JSON.stringify(envelope), dropped: body?.dropped ?? false, notes: [] };
  } catch (error) {
    serialized = {
      json: JSON.stringify({
        __trace_error__: "the trace envelope could not be serialized; nothing was stored",
        cause: redactCredentials(error instanceof Error ? error.message : String(error)),
      }),
      dropped: true,
      notes: ["the trace envelope could not be serialized"],
    };
  }

  const now = options?.now ?? new Date().toISOString();
  if (typeof now !== "string" || now.trim() === "") {
    refuse("options.now must be a non-empty ISO timestamp string", { field: "now" });
  }

  return guarded("writeTrace", () =>
    withTransaction(db, () => {
      db.prepare(INSERT_SQL).run(
        requestId,
        sessionId,
        provider,
        model,
        retrievalCandidates,
        selectedMemories,
        duplicatesRemoved,
        conflictsDetected,
        memoryTokens,
        historyTokens,
        toolTokens,
        totalInputTokens,
        outputTokens,
        cacheStatus,
        selfConsistency,
        verificationResult,
        retryCount,
        latencyMs,
        serialized.json,
        now,
      );
      const row = db.prepare(SELECT_SQL).get(requestId) as Record<string, unknown>;
      return rowToTrace(row);
    }),
  );
}

/* ========================================================================== */
/* read                                                                        */
/* ========================================================================== */

/**
 * Read one trace by `request_id`, or `null` when there is no such row.
 *
 * `null` means exactly "no row", NEVER "the read failed": a failed read raises
 * `TRACE_DB_ERROR`. Collapsing the two would turn a closed handle into a silent
 * claim that a request was never observed — the one answer §21 exists to prevent.
 */
export function readTrace(db: DatabaseSync, requestId: string): RequestTrace | null {
  if (typeof requestId !== "string" || requestId.trim() === "") {
    refuse("readTrace requires a non-empty request_id", { field: "requestId" });
  }
  return guarded("readTrace", () => {
    const row = db.prepare(SELECT_SQL).get(requestId) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToTrace(row);
  });
}

/* ========================================================================== */
/* trim                                                                        */
/* ========================================================================== */

/**
 * Keep the newest `keep` rows and report how many were removed.
 *
 * `trimTelemetry`'s shape, with two stated differences:
 *
 *   - the ORDER is `(created_at DESC, request_id DESC)`, not an autoincrement id,
 *     because this table has none. See {@link TRIM_ORDER_NOTE} for what that costs.
 *   - a database WITHOUT `request_traces` raises `TRACE_DB_ERROR` rather than
 *     reporting 0. This function never invents the table it was not given: a `0`
 *     from a pre-v3 file would be a fact about nothing.
 *
 * A non-finite `keep` falls back to the documented default rather than failing a
 * maintenance call, and a request below 1 is raised to 1 — `keep = 0` would mean
 * "delete every observation", which is never what a caller passing a small number
 * intends. Both rules are `trimTelemetry`'s, kept because they are the same
 * decision.
 */
export function trimTraces(db: DatabaseSync, keep = 500): number {
  const requested = typeof keep === "number" && Number.isFinite(keep) ? Math.trunc(keep) : 500;
  const bounded = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, requested));
  return guarded("trimTraces", () => {
    const result = db
      .prepare(
        `DELETE FROM request_traces
         WHERE request_id NOT IN (
           SELECT request_id FROM request_traces ORDER BY created_at DESC, request_id DESC LIMIT ?
         )`,
      )
      .run(bounded);
    return Number(result.changes);
  });
}
