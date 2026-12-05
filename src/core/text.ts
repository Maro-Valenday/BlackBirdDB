/**
 * Shared primitives for the BlackBirdDB storage core.
 *
 * This module is deliberately dependency-free (node builtins only) so it can be
 * unit-tested in isolation and imported from every other core module without
 * creating an import cycle. The shared error type lives in store.ts (the
 * foundation module) for the same reason: text.ts must not import from it.
 */

import { createHash, randomUUID } from "node:crypto";

/** SPEC.md §3: `title ... <=120 chars`. */
export const TITLE_MAX_CHARS = 120;

/** SPEC.md §6: `excerpt` is <= 200 chars. Hard requirement. */
export const EXCERPT_MAX_CHARS = 200;

/** SPEC.md §6: `limit` defaults to 5. */
export const SEARCH_LIMIT_DEFAULT = 5;

/** SPEC.md §6: `limit` is capped at 20. */
export const SEARCH_LIMIT_MAX = 20;

/** Marker appended/prefixed to a truncated excerpt. ASCII on purpose. */
export const ELLIPSIS = "...";

/** Upper bound on tokens turned into one FTS5 MATCH expression. */
export const MAX_QUERY_TOKENS = 32;

/** Longest single query token forwarded to FTS5. */
export const MAX_QUERY_TOKEN_CHARS = 64;

interface QueryTokenCandidate {
  value: string;
  start: number;
}

/** Return the start of the final structured query clause, or -1 when absent. */
export function structuredQueryBoundary(query: string): number {
  const colon = query.lastIndexOf(":");
  return colon >= 0 ? colon : Math.max(query.lastIndexOf("?"), query.lastIndexOf("\n"));
}

/**
 * Keep the legacy first-appearance cap for ordinary prose, but reserve part of
 * the bounded query for the final structured clause when a prompt contains a
 * colon, question mark, or explicit line break. Long model prompts commonly put
 * the actual technical question after such a boundary; dropping that clause
 * makes FTS rank instructions and boilerplate instead of the requested fact.
 * The result remains capped at MAX_QUERY_TOKENS and is deterministic.
 */
function selectBoundedQueryTokens(candidates: readonly QueryTokenCandidate[], query: string): string[] {
  if (candidates.length <= MAX_QUERY_TOKENS) return candidates.map((candidate) => candidate.value);

  const boundary = structuredQueryBoundary(query);
  if (boundary < 0) return candidates.slice(0, MAX_QUERY_TOKENS).map((candidate) => candidate.value);

  const tail = candidates.filter((candidate) => candidate.start > boundary).slice(0, MAX_QUERY_TOKENS - 8);
  const headSlots = MAX_QUERY_TOKENS - tail.length;
  const head = candidates.slice(0, headSlots);
  const selected = [...head, ...tail];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of selected) {
    const key = candidate.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate.value);
    if (out.length >= MAX_QUERY_TOKENS) break;
  }
  return out;
}

/**
 * The project's PUBLIC name (TASK.md "НОВОЕ НАЗВАНИЕ"). One exported constant,
 * so the string is never retyped into a second place and the rename cannot
 * half-happen.
 *
 * PRESENTATION ONLY, and deliberately NOT the MCP `serverInfo.name`: that stays
 * `blackbirddb` in src/mcp/server.ts, because every deployed
 * `.opencode/opencode.jsonc` keys its `mcp` block off that literal, so renaming
 * it would silently disable BlackBird for every current user with no error to
 * explain it. The same holds for `PLUGIN_ID`, `PLUGIN_COMPACTION_PREFIX`, the
 * `[blackbirddb-memory]` block header, `DEFAULT_DB_PATH` and `BlackBirdError`.
 *
 * Do not "finish" the rename by folding those identifiers into this one.
 * tests/cluster-15-public-name.test.ts pins both halves - the new name where the
 * model sees it AND the legacy literals where config and state keys live.
 */
export const PUBLIC_NAME = "BlackBird DB Cluster";

/**
 * SPEC.md §6: "Default tool descriptions are one line each, in English,
 * no examples." Exported here so the MCP layer and the skills cannot drift
 * apart, and so the one-line/no-example property is asserted by a test.
 *
 * `PUBLIC_NAME` is deliberately in `memory_search` and nowhere else (one
 * mention): these strings ship to the model on every `tools/list`, so
 * the brand token costs tokens on every turn, and section 22 of the brief
 * forbids optimising for "more is better". `memory_search` is first in
 * SPEC.md section 6 order and is the tool the model reaches for first. The
 * "(default)" dropped from its line is not lost information: `scope` declares
 * `default: "project"` in its own JSON schema (src/mcp/tools.ts).
 */
export const TOOL_DESCRIPTIONS = Object.freeze({
  memory_search: `${PUBLIC_NAME}: search memory. scope: project, global, or both (project first).`,
  // The remaining descriptions carry NO brand token on purpose - see the note above.
  memory_get: "Read one memory record or snapshot by id.",
  memory_save: "Save one durable fact, decision, constraint, failure or fix.",
  memory_snapshot: "Save the current project state as a deduplicated snapshot.",
  memory_lifecycle: "Reinforce, supersede, retract, merge or archive memory; required proof; correct errors.",
  codebase_map: "Map codebases by paths, symbols, imports, calls, impact, entry points and tests.",
  error_memory: "Record and find error symptoms and fixes; caller-reported test checks remain unverified.",
  engineering_invariants: "Read confirmed BBDB engineering rules and their enforcing checks.",
  codebase_experience: "Find verified precedents and safe templates; inspect advisory strategies.",
  ai_panic: "Analyze prompts, coordinate provider-neutral tasks, and enforce independent acceptance.",
  coordination: "Register sessions and tasks; inspect project activity and bounded events.",
});

export type ToolName = keyof typeof TOOL_DESCRIPTIONS;

/** ISO-8601 UTC, e.g. 2026-10-02T11:22:33.456Z. Generated once per operation. */
export function isoTimestamp(now: Date = new Date()): string {
  return now.toISOString();
}

/** SPEC.md §3: `'rec_' + 16 hex`. */
export function newRecordId(): string {
  return "rec_" + randomUUID().replace(/-/g, "").slice(0, 16);
}

/** Number of Unicode code points (not UTF-16 units) of a string. */
export function charCount(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Deterministic JSON: object keys sorted recursively, array order preserved
 * (array order is data, not key order), `undefined` object members dropped
 * exactly like JSON.stringify drops them.
 *
 * Rejects anything that is not plain JSON data instead of silently coercing
 * it, because a silently coerced value produces a content_hash that no longer
 * describes what is stored.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string") return JSON.stringify(value);
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    const n = value as number;
    if (!Number.isFinite(n)) {
      throw new TypeError(`canonicalJson: non-finite number ${String(n)} is not JSON data`);
    }
    return JSON.stringify(n);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new TypeError(
    `canonicalJson: value of type ${t} is not JSON data (plain objects, arrays, strings, numbers, booleans, null only)`,
  );
}

/**
 * Shallow key removal. SPEC.md §5 excludes `timestamp`, which is a TOP-LEVEL
 * field of the snapshot document. Nested stamps (e.g. `evidence[i].at`) are
 * deliberately NOT stripped: they are evidence, not bookkeeping.
 */
export function omitKeys(
  value: Record<string, unknown>,
  ignored: readonly string[],
): Record<string, unknown> {
  const drop = new Set(ignored);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (drop.has(key)) continue;
    out[key] = value[key];
  }
  return out;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** SPEC.md §5: `sha256(canonical_json(body_without timestamp))`. */
export function contentHash(value: unknown, ignoredKeys: readonly string[] = []): string {
  const subject = isPlainObject(value) ? omitKeys(value, ignoredKeys) : value;
  return sha256Hex(canonicalJson(subject));
}

/** Collapse every whitespace run to a single space and trim: excerpts stay one line. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Split free text into searchable terms: runs of letters/digits/underscore.
 * Unicode-aware so Cyrillic and CJK terms survive (CJK has no spaces, so each
 * ideograph run becomes one token).
 */
export function tokenizeQuery(query: string): string[] {
  const candidates: QueryTokenCandidate[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const token = match[0].slice(0, MAX_QUERY_TOKEN_CHARS);
    if (token.length === 0) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ value: token, start: match.index ?? 0 });
  }
  return selectBoundedQueryTokens(candidates, query);
}

/**
 * Build an FTS5 MATCH expression that cannot be read as FTS5 syntax: every term
 * is wrapped in double quotes (so `drop table`, `-`, `*`, `:` and friends are
 * literal text), and terms are OR-ed for recall. Returns null when the query
 * holds no searchable term, which callers treat as "no hits" rather than an error.
 */
export function toFtsMatchExpression(query: string): string | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * Build the search excerpt for a hit.
 *
 * Hard guarantees (SPEC.md §6, tested):
 *  - never longer than `max` UTF-16 units AND never longer than `max` code points;
 *  - never cuts a surrogate pair in half;
 *  - centred on the first query term that actually occurs in the body, so the
 *    useful part of a long record is visible;
 *  - the full body is never returned (a 5000-char body yields <= max chars).
 */
export function excerpt(body: string, query?: string, max: number = EXCERPT_MAX_CHARS): string {
  const flat = collapseWhitespace(body);
  const points = Array.from(flat);
  // Reserve room for both ellipses so the guarantee holds on every path.
  const budget = Math.max(0, max - 2 * ELLIPSIS.length);

  let anchorCodePoint = 0;
  const lower = flat.toLowerCase();
  for (const term of tokenizeQuery(query ?? "")) {
    const at = lower.indexOf(term.toLowerCase());
    if (at >= 0) {
      // UTF-16 index -> code-point index, so centring is correct for non-ASCII.
      anchorCodePoint = Array.from(flat.slice(0, at)).length;
      break;
    }
  }

  let start = 0;
  if (anchorCodePoint > budget) {
    start = anchorCodePoint - Math.floor((budget - 1) / 2);
  }
  if (start < 0) start = 0;
  let end = Math.min(points.length, start + budget);
  if (end <= start) {
    // Body shorter than the budget: show all of it, no ellipses.
    return points.join("");
  }

  const prefix = start > 0 ? ELLIPSIS : "";
  const suffix = end < points.length ? ELLIPSIS : "";
  return prefix + points.slice(start, end).join("") + suffix;
}
