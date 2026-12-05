/**
 * Loss-aware query normalization (TASK.md §19, contract module `normalize.ts`).
 *
 * Pure: no database, no filesystem, no clock. A deterministic function of one
 * string, and IDEMPOTENT — normalizing twice yields the same terms.
 *
 * The word "loss-aware" is the whole design. FTS5's unicode61 tokenizer folds
 * `memorySearchQuery` to the single token `memorysearchquery` and folds
 * `session.tool.success` to three separate tokens. So a query needs BOTH forms:
 * the whole token (to match what the index actually holds) and its subtokens (to
 * match prose that says "memory search" separately). Sending only one of the two
 * is how a "lossy" normalizer silently loses recall.
 *
 * What this module deliberately does NOT do (TASK §19):
 *  - no ASCII folding, no transliteration, no diacritics stripping, no NFKD.
 *    A Russian query must tokenize into Russian tokens; the diacritic in `naïve`
 *    is part of the word.
 *  - never throws. Empty, whitespace and punctuation-only input are an honest
 *    empty result, not an error.
 *  - never mutates `original`. It is kept verbatim for evidence and telemetry.
 */

import { MAX_QUERY_TOKENS, MAX_QUERY_TOKEN_CHARS, structuredQueryBoundary } from "./text.ts";

/**
 * Caps on the normalized query. These are the v1 FTS5 caps reused as-is
 * (`text.ts`), NOT new numbers: a 2.0 query must not be able to forward a
 * longer token or a longer term list to SQLite than a v1 query could, or the
 * two builds would disagree about what is searchable.
 *
 * - maxTerms 32: v1's MAX_QUERY_TOKENS. One query with 40 terms is a paste, and
 *   an OR of 40 terms is a slow query.
 * - maxTermChars 64: v1's MAX_QUERY_TOKEN_CHARS, one FTS5 token.
 */
export const NORMALIZE_LIMITS = {
  maxTerms: MAX_QUERY_TOKENS,
  maxTermChars: MAX_QUERY_TOKEN_CHARS,
} as const;

export interface NormalizedQuery {
  /** The caller's query, byte-for-byte, for evidence and telemetry (§19). */
  original: string;
  /**
   * Search terms: lowercased, deduped by lowercased value, first-appearance
   * order, capped at `NORMALIZE_LIMITS.maxTerms`.
   */
  terms: string[];
  /**
   * Bounded retrieval terms. This preserves `terms`' legacy first-appearance
   * contract while retaining the final structured clause of a long prompt when
   * it contains the actual technical question.
   */
  searchTerms?: string[];
  /**
   * Whole technical tokens FTS5 cannot match on its own: paths, dotted ids,
   * version strings, event names, snake/kebab identifiers. Kept for the §18
   * trigram fallback and for evidence; deliberately NOT mixed into `terms`,
   * because the main index already split them and would never match the whole.
   */
  compoundTerms: string[];
}

/**
 * One maximal "word run" from the query: an optional UNC prefix (`\\server` or
 * `//server`) plus one or more runs of letters/digits/underscore joined by
 * `. _ : \ / -`.
 *
 * Unicode-aware on purpose: `\p{L}` matches Cyrillic and CJK, so a Russian query
 * yields Russian runs and a CJK string yields ideograph runs.
 */
const RUN_PATTERN = /(?:\\\\|\/\/)?[\p{L}\p{N}_]+(?:[.\-_:\/\\]+[\p{L}\p{N}_]+)*/gu;

/** The separators that make a run "compound". */
const SEPARATOR_PATTERN = /[.\-_:\/\\]/;

/**
 * Split a run on its separators. The UNC prefix produces an empty leading
 * segment, which is dropped — the prefix itself is part of the compound term.
 */
function splitOnSeparators(run: string): string[] {
  return run.split(/[.\-_:\/\\]+/).filter((part) => part !== "");
}

function isUpperCaseChar(ch: string): boolean {
  return ch !== "" && ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function isLowerCaseChar(ch: string): boolean {
  return ch !== "" && ch === ch.toLowerCase() && ch !== ch.toUpperCase();
}

/**
 * Split an identifier at its internal case boundaries: `memorySearchQuery` ->
 * [memory, search, query], `MemoryStore` -> [memory, store], and
 * `HTTPServer` -> [http, server] via the acronym boundary (UPPER UPPER+lower).
 *
 * Digits are neither upper nor lower, so `v2` stays one piece.
 *
 * This is a case-boundary split, NOT ASCII folding: `ПамятьПоиск` splits into
 * Cyrillic pieces and no character is ever substituted for another.
 */
function splitCaseBoundaries(token: string): string[] {
  const chars = Array.from(token);
  if (chars.length < 2) return [token];
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const prev = chars[i - 1];
    const next = i + 1 < chars.length ? chars[i + 1] : "";
    const startsWord =
      current !== "" &&
      ((isLowerCaseChar(prev) && isUpperCaseChar(ch)) || // memorySearch
        (isUpperCaseChar(prev) && isUpperCaseChar(ch) && isLowerCaseChar(next))); // HTTPServer
    if (startsWord) {
      out.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.filter((part) => part !== "");
}

/**
 * Truncate on CODE POINTS, not UTF-16 units. text.ts's own tokenizer slices on
 * UTF-16 units and can therefore cut a surrogate pair in half at exactly 64
 * units; producing a lone surrogate here would corrupt an FTS5 term. For every
 * BMP token the two produce identical output.
 */
function clampTermChars(token: string, maxChars: number): string {
  const points = Array.from(token);
  return points.length <= maxChars ? token : points.slice(0, maxChars).join("");
}

/** An accumulator that keeps order, dedupes case-insensitively and enforces a cap. */
class TermList {
  private readonly seen = new Set<string>();
  private readonly out: string[] = [];
  private readonly max: number;

  // No TypeScript parameter property: node's strip-only mode erases types and
  // refuses to emit the constructor assignment.
  constructor(max: number) {
    this.max = max;
  }

  add(value: string): void {
    if (this.out.length >= this.max) return;
    const key = value.toLowerCase();
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.out.push(value);
  }

  values(): string[] {
    return this.out;
  }
}

function prioritizeTerms(values: readonly string[], original: string): string[] {
  if (values.length <= NORMALIZE_LIMITS.maxTerms) return [...values];
  const boundary = structuredQueryBoundary(original);
  if (boundary < 0) return values.slice(0, NORMALIZE_LIMITS.maxTerms);
  const lower = original.toLowerCase();
  const tail = values
    .map((value, index) => ({ value, index, position: lower.lastIndexOf(value.toLowerCase()) }))
    .filter((item) => item.position > boundary)
    .sort((left, right) => left.position - right.position || left.index - right.index)
    .slice(0, NORMALIZE_LIMITS.maxTerms - 8)
    .map((item) => item.value);
  const head = values.slice(0, NORMALIZE_LIMITS.maxTerms - tail.length);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of [...head, ...tail]) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= NORMALIZE_LIMITS.maxTerms) break;
  }
  return out;
}

/**
 * Normalize a query into searchable terms plus the whole technical tokens.
 *
 * Never throws, for any input. A non-string is treated as the empty query.
 */
export function normalizeQuery(raw: string): NormalizedQuery {
  const original = typeof raw === "string" ? raw : "";
  const terms = new TermList(NORMALIZE_LIMITS.maxTerms);
  const allTerms = new TermList(Number.MAX_SAFE_INTEGER);
  const compounds = new TermList(NORMALIZE_LIMITS.maxTerms);
  if (original === "") return { original, terms: [], searchTerms: [], compoundTerms: [] };

  for (const match of original.matchAll(RUN_PATTERN)) {
    const run = match[0];
    // A run is "compound" when it carries a separator or a UNC prefix.
    if (SEPARATOR_PATTERN.test(run)) {
      compounds.add(clampTermChars(run.toLowerCase(), NORMALIZE_LIMITS.maxTermChars));
    }
    for (const segment of splitOnSeparators(run)) {
      // The WHOLE segment is a term in its own right: that is the form the
      // FTS5 index actually holds for this token. Case boundaries are split on
      // the ORIGINAL segment, because lowercasing first would erase them and
      // turn `HTTPServer` into one token that matches nothing in prose.
      const normalizedSegment = clampTermChars(segment.toLowerCase(), NORMALIZE_LIMITS.maxTermChars);
      terms.add(normalizedSegment);
      allTerms.add(normalizedSegment);
      for (const part of splitCaseBoundaries(segment)) {
        const normalizedPart = clampTermChars(part.toLowerCase(), NORMALIZE_LIMITS.maxTermChars);
        terms.add(normalizedPart);
        allTerms.add(normalizedPart);
      }
    }
  }

  return {
    original,
    terms: terms.values(),
    searchTerms: prioritizeTerms(allTerms.values(), original),
    compoundTerms: compounds.values(),
  };
}

/**
 * Whole-word containment, case-insensitive, Unicode-aware.
 *
 * Used by freshness (keyword classifier) and ranking (where a query term hit)
 * so that "config" does not match "configuration" and "память" does match
 * "ПАМЯТЬ". Never throws; an empty token matches nothing.
 */
export function containsToken(text: string, token: string): boolean {
  if (typeof text !== "string" || typeof token !== "string" || token === "") return false;
  const haystack = text.toLowerCase();
  const needle = token.toLowerCase();
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    const before = at === 0 ? "" : haystack.slice(at - 1, at);
    const after = at + needle.length >= haystack.length ? "" : haystack.slice(at + needle.length, at + needle.length + 1);
    if (!isWordChar(before) && !isWordChar(after)) return true;
    at = haystack.indexOf(needle, at + 1);
  }
  return false;
}

function isWordChar(ch: string): boolean {
  return ch !== "" && /[\p{L}\p{N}_]/u.test(ch);
}

/**
 * Case- and whitespace-folded text, for "is this the same fact?" comparisons
 * (read-time near-duplicate detection). Folding is restricted to whitespace and
 * case: no transliteration, no punctuation removal, no non-ASCII rewriting.
 */
export function foldText(text: string): string {
  if (typeof text !== "string") return "";
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}
