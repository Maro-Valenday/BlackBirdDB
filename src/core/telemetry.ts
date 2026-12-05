/**
 * Lightweight, SECRET-SAFE search telemetry (TASK.md 20, 21, 25; contract
 * module `telemetry.ts`).
 *
 * The whole point of this module is the ONE thing it must never do: store the
 * user's query. Persistent memory is the most durable thing an agent writes and
 * the last place a credential should end up, so:
 *
 *   query_hash     = sha256Hex(raw)  - the query is still COMPARABLE (the same
 *                    query twice produces the same hash, two different queries do
 *                    not) but is not RECOVERABLE.
 *   query_preview  = the raw query, credential-redacted and then hard-truncated.
 *
 * Redaction keeps the KEY and replaces the VALUE, so a telemetry row stays
 * diagnosable ("someone searched for an api_key") without holding the key. It
 * runs BEFORE truncation, because truncating first would leave a secret sitting
 * in the first N characters where the preview keeps it.
 *
 * Nothing in this module writes to stdout or stderr. Telemetry goes to the
 * database or nowhere.
 */

import type { DatabaseSync } from "node:sqlite";

import { sha256Hex } from "./text.ts";

/* -------------------------------------------------------------------------- */
/* the closed vocabularies (TASK.md 20, 21)                                   */
/* -------------------------------------------------------------------------- */

/**
 * Why a search returned nothing, in the FIXED resolution order. The order is
 * semantic, not cosmetic: `WRONG_SCOPE` must be decided before
 * `NO_LEXICAL_MATCH` because both are true when a matching row exists outside the
 * searched scope, and only the scope-ignoring probe retrieval.ts runs tells those
 * two apart. `EMPTY_DATABASE` is first because it makes the rest vacuous.
 */
export const NO_HIT_REASONS = [
  "EMPTY_DATABASE",
  "WRONG_SCOPE",
  "NO_LEXICAL_MATCH",
  "FILTERED_SUPERSEDED",
  "BELOW_THRESHOLD",
] as const;
export type NoHitReason = (typeof NO_HIT_REASONS)[number];

/**
 * The MODEL-FACING companion. Compact on purpose (TASK.md 21): this string is
 * text an agent pays for on every empty search.
 */
export const NO_HIT_CODES = ["NO_MATCH_IN_PROJECT", "NO_MATCH_IN_GLOBAL", "NO_CURRENT_MATCH"] as const;
export type NoHitCode = (typeof NO_HIT_CODES)[number];

/* -------------------------------------------------------------------------- */
/* the kill switch                                                             */
/* -------------------------------------------------------------------------- */

/** Environment variable that disables telemetry entirely. */
export const TELEMETRY_ENV = "BLACKBIRD_TELEMETRY";

/**
 * Only the exact lowercase string "off" disables telemetry.
 *
 * "off" and not a truthiness test, because "OFF", "0" and "false" are all
 * plausible things for a human to type, and silently DROPPING the telemetry
 * someone explicitly asked for is worse than writing a row they did not want.
 * An unset or empty value means "on", which is the v1 behaviour of every other
 * env var in this package (store.ts `dbPathFromEnv`).
 */
export function telemetryDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[TELEMETRY_ENV] === "off";
}

/* -------------------------------------------------------------------------- */
/* redaction                                                                   */
/* -------------------------------------------------------------------------- */

/** What a redacted value is replaced with. ASCII, stable, greppable. */
export const REDACTED = "<redacted>";

/** Hard cap on the stored preview, in CODE POINTS. */
export const QUERY_PREVIEW_MAX_CHARS = 120;

/**
 * Credential KEY names, matched case-insensitively. The list is closed and
 * exported so the coverage test can enumerate it instead of sampling it.
 */
export const SECRET_KEYS: readonly string[] = Object.freeze([
  "password",
  "passwd",
  "secret",
  "token",
  "api_key",
  "api-key",
  "apikey",
  "authorization",
  "bearer",
  "private_key",
  "privatekey",
  "client_secret",
]);

/**
 * Every character that may sit INSIDE an unquoted value and therefore must END
 * one - the mirror image of {@link GAP_CHAR_CLASS}, which lists the characters
 * that may sit BETWEEN a key, its separator and its value.
 *
 * IT IS NOT `\s`, for the same reason the gap is not `\s`. JavaScript's `\s`
 * matches six of the ten line boundaries - LF, CR, VT, FF, LS, PS - but NOT NEL
 * (U+0085), FS (U+001C), GS (U+001D) or RS (U+001E), which ARE boundaries by the
 * Unicode STerm definition and by Python's `str.splitlines`.
 *
 * THIS IS THE SIXTH PLACE that argument had to be applied, and the sixth was the
 * one that actually hurt. Written as `[^\s,;]+`, an unquoted value run crossed
 * NEL/FS/GS/RS, swallowed the NEXT member's key name along with it, and left
 * that member's whole credential in cleartext with nothing left to match on:
 *     in  api_key: A<NEL>token: sk-proj-ENTIRE-VALUE
 *     out api_key=<redacted> sk-proj-ENTIRE-VALUE    <- key eaten, secret stored
 * That is not the disclosed "a tail survives" limit. It is the entire next
 * credential surviving, which is what {@link redactCredentials} exists to
 * prevent. It was pre-existing at HEAD, not introduced here, and it reached
 * disk through session_id, provider, model and cache_evidence.
 *
 * Six occurrences of one argument is not bad luck, it is the same design signal
 * as the gaps had: a boundary decision written out by hand in one place and
 * differently in another WILL drift. Hence ONE source, read by both the gap
 * class and the value class.
 */
const KEY_STOP_SOURCE = `\\s\u0085\u001c\u001d\u001e`;

/**
 * THE SAME SET, AS AN ACTUAL CHARACTER CLASS.
 *
 * `KEY_STOP_SOURCE` is bare characters, which is what a NEGATED class needs
 * (`[^${KEY_STOP_SOURCE},;]`). It is NOT what a bare quantifier needs: writing
 * `(?:${KEY_STOP_SOURCE})+` produces `(?:\s<NEL><FS><GS><RS>)+`, a SEQUENCE of
 * five characters repeated - not five alternatives. Such a sequence matches only
 * a boundary run in exactly that order, so a scheme gap built that way silently
 * stops matching anything, and the credential after it survives. That is how
 * DEFECT F1f behaved the first time it was "fixed".
 *
 * So there are two derived forms and BOTH come from the one source: the bare
 * characters for negated classes, and this bracketed class for anything that
 * wants to match one-or-more boundaries. There is still nowhere to type `\s`.
 */
const KEY_STOP_CLASS = `[${KEY_STOP_SOURCE}]`;

/**
 * A value, i.e. everything after the `:` / `=`. Either a quoted string, or a run
 * of characters that can be an unquoted value at all. When the value starts with
 * an auth SCHEME (`Bearer x`, `Basic x`, `Token x`) the scheme is part of the
 * value, so `authorization: Bearer abc` redacts `abc` too instead of stopping at
 * `Bearer` and leaking everything after it.
 *
 * DEFECT F1f. That scheme gap was a bare `\s`, which covers only 6 of the 10
 * boundaries. On NEL / FS / GS / RS it did not match, the value stopped at
 * `Bearer`, and the token survived with nothing left to match on. The gap now
 * reads {@link KEY_STOP_CLASS}.
 */
const SECRET_VALUE = `(?:(?:Bearer|Basic|Token|Digest)${KEY_STOP_CLASS}+)?(?:"[^"]*"|'[^']*'|[^${KEY_STOP_SOURCE},;]+)`;

/**
 * The one key alternation, shared by every pattern that matches a secret key by
 * NAME. Hoisted because there are now two consumers - the text rule and the JSON
 * FRAGMENT rule - and a second hand-written copy of the key list is a list that
 * will drift from {@link SECRET_KEYS}: a key added to the contract would be
 * honoured by one rule and silently missed by the other. `-` / `_` are made
 * optional so `api_key`, `api-key` and `apikey` are one key, exactly as
 * {@link normalizeSecretKey} collapses them on the structural path.
 *
 * It is REGEX SOURCE built from a data list, so a key carrying a regex
 * metacharacter would corrupt BOTH consumers silently rather than throw. Every
 * current entry is `[a-z0-9_-]` only; a new key outside that alphabet must be
 * escaped here (or the test below it must be extended to enforce it).
 */
const SECRET_KEY_ALTERNATION = SECRET_KEYS.map((k) => k.replace(/[_-]/g, "[_-]?")).join("|");

/**
 * Every character that may sit between a key and the `:` / `=` that introduces its
 * value, or between that separator and the value itself - in ANY of the rules.
 *
 * IT IS NOT `\s`, and the reason is the same class of defect the line-break set
 * exists to prevent. JavaScript's `\s` matches six of the ten characters in
 * {@link LINE_BREAK_SOURCE} - LF, CR, VT, FF, LS, PS - but NOT NEL (U+0085), FS
 * (U+001C), GS (U+001D) or RS (U+001E), which ARE line boundaries by the Unicode
 * STerm definition and by Python's `str.splitlines`. A gap written as `\s*`
 * therefore works for a newline and silently fails for those four. Adding the four
 * that `\s` misses is a no-op for the six it already matches, and closes the rest.
 *
 * This gap was found in FIVE positions, across two different rules, and each
 * time a credential reached the trace store intact. A sixth time, in the value
 * class of the SAME text rule, it crossed a boundary in the other direction and
 * ate the next member's key - see {@link KEY_STOP_SOURCE}. Five times is not bad
 * luck, it is a design signal: a gap written out by hand in one place and
 * differently in another WILL drift. Hence one constant, and every gap uses it.
 *
 * It is derived from {@link KEY_STOP_SOURCE} rather than spelled out again, so
 * the gap and the value-stop can never disagree about what a boundary is - which
 * is precisely the disagreement that produced the sixth defect.
 *
 * IT IS ONE CHARACTER CLASS, NOT AN ALTERNATION. `(?:\\s|[${LINE_BREAK_SOURCE}])*`
 * says the same thing twice over, which is a trap twice over. Correctness: the two
 * branches overlap, because `\s` already contains six of the ten, so a boundary in
 * both has more than one path through the pattern. Performance, which is what
 * actually bit: a star over an overlapping alternation is ambiguous and the engine
 * retries it. Measured on a 32 kB run of `api_key` followed by spaces,
 * `redactCredentials` took 1829 ms where the pre-change module took 0.23 ms - a
 * factor of 8000, growing roughly with the square of the gap. A single class cannot
 * be ambiguous, and a single-class star followed by a required `:` has exactly one
 * candidate length per start position. After the change: 0.57 ms.
 */
const GAP_CHAR_CLASS = `[${KEY_STOP_SOURCE}]`;

/** `key: value` / `key=value`, keeping the key. */
const KEY_VALUE_PATTERN = new RegExp(
  `\\b(${SECRET_KEY_ALTERNATION})\\b${GAP_CHAR_CLASS}*[:=]${GAP_CHAR_CLASS}*${SECRET_VALUE}`,
  "gi",
);

/**
 * A `Bearer <token>` header with no key in front of it.
 *
 * DEFECT F1f. The separator was a bare `\s`, which covers only 6 of the 10
 * boundaries in KEY_STOP_SOURCE. On NEL / FS / GS / RS the gap below did not
 * match, the value was left to fall to whatever rule came next, and the token
 * survived: `Bearer<RS>sk-live-...` came through with the credential intact.
 * That is the same shape as F1e one position to the left, and it was reached by
 * running the identical argument for the SEVENTH time.
 *
 * It is built with `new RegExp` rather than written as a literal, because a
 * literal cannot interpolate KEY_STOP_SOURCE and a second hand-written list is
 * exactly the defect this whole chain of findings is about. If you are adding
 * a rule with a gap in it, take the separator from KEY_STOP_SOURCE; do not type
 * `\s` there, and see the executable invariant in the test file.
 */
const BEARER_PATTERN = new RegExp(
  `\\b(bearer)${KEY_STOP_CLASS}+([A-Za-z0-9\\-._~+/]{10,}={0,2})`,
  "gi",
);

/** A PEM private-key block, complete or truncated at the end of the string. */
const PEM_PATTERN = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** An AWS access key id. */
const AWS_PATTERN = /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16}\b/g;

/** A GitHub personal access / OAuth / user / server / refresh token. */
const GITHUB_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{36,}/g;

/** A Slack token. */
const SLACK_PATTERN = /\bxox[baprs]-[A-Za-z0-9-]{10,}/g;

/** Three base64url dot-separated segments: the JWT SHAPE. */
const JWT_SHAPE_PATTERN = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/**
 * Is this really a JWT, or just three dot-separated words?
 *
 * The shape alone is far too loose to redact on: `1.2.3`, `v10.20.30` and
 * `session.tool.success` all match it, and redacting a version number would be a
 * silent corruption of an ordinary query. So the FIRST segment is base64url
 * decoded and must be a JSON OBJECT carrying an `alg` key - which is what a JWT
 * header is and what nothing else in a search query is.
 *
 * A decode failure is `false`, never a throw: a query is arbitrary text and must
 * never be able to fail a search.
 */
export function looksLikeJwt(candidate: string): boolean {
  const head = candidate.split(".")[0]!;
  let decoded: string;
  try {
    const normalized = head.replace(/-/g, "+").replace(/_/g, "/");
    decoded = Buffer.from(normalized, "base64").toString("utf8");
  } catch {
    return false;
  }
  const at = decoded.indexOf("{");
  const end = decoded.lastIndexOf("}");
  if (at < 0 || end <= at) return false;
  try {
    const parsed: unknown = JSON.parse(decoded.slice(at, end + 1));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>)["alg"] === "string"
    );
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* the JSON path                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The keys `SECRET_KEYS` normalised the way a JSON member name has to be matched:
 * casefolded and stripped of `-` / `_`, so `apiKey`, `api_key`, `api-key` and
 * `APIKEY` are ONE key rather than four spellings. Derived from the exported
 * vocabulary, never a second list that could drift away from it.
 */
const SECRET_KEYS_NORMALIZED: ReadonlySet<string> = new Set(
  SECRET_KEYS.map((k) => normalizeSecretKey(k)),
);

function normalizeSecretKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isSecretKey(key: string): boolean {
  return SECRET_KEYS_NORMALIZED.has(normalizeSecretKey(key));
}

/**
 * Guard on the JSON walk. `JSON.parse` already refuses pathological input, but the
 * WALK is recursive and a deeply nested payload must not blow the stack: a
 * telemetry row is never worth a RangeError, and `redactCredentials` is total by
 * contract.
 */
const MAX_JSON_DEPTH = 64;

interface JsonWalkResult {
  /** The (possibly rewritten) value. */
  value: unknown;
  /** Whether anything was actually replaced. */
  changed: boolean;
}

function redactJsonValue(value: unknown, depth: number): JsonWalkResult {
  if (depth > MAX_JSON_DEPTH) {
    // Too deep to inspect safely: a credential could be hiding anywhere below,
    // so the whole subtree goes rather than being passed through unexamined.
    return { value: REDACTED, changed: true };
  }

  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const r = redactJsonValue(item, depth + 1);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: changed ? next : value, changed };
  }

  if (value !== null && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(key)) {
        // The WHOLE value goes, whatever its type: a credential is not always a
        // string (`{"token":1234567890}` is a real leak), and a nested object
        // under a secret key is a secret too.
        // Re-assigning REDACTED over an already-redacted value is idempotent.
        next[key] = REDACTED;
        if (child !== REDACTED) changed = true;
        continue;
      }
      const r = redactJsonValue(child, depth + 1);
      if (r.changed) changed = true;
      next[key] = r.value;
    }
    return { value: changed ? next : value, changed };
  }

  // A primitive leaf. Non-string values cannot be recognised as credentials by
  // shape, so they pass through; a JSON leaf that IS a secret only survives under
  // a non-secret key, which is not what this rule is for (see the module header:
  // the KEY names are the contract).
  return { value, changed: false };
}

/** Opener -> the closer that balances it. */
const CLOSERS: Readonly<Record<string, string>> = Object.freeze({ "{": "}", "[": "]" });

/**
 * A DoS guard, not a correctness limit.
 *
 * A region that turns out not to be JSON is re-entered one character later, so
 * pathological text can in principle make the scan quadratic. This caps the
 * characters one call may scan. It is set two orders of magnitude above any real
 * query - a 10 KB query spends a few thousand - so on operator input it never
 * engages and it is never the reason a credential survives.
 */
const MAX_JSON_SCAN_STEPS = 1 << 20;

/**
 * Redact credentials inside JSON, structurally - in a whole payload, in a
 * fragment embedded in prose, and in a truncated one.
 *
 * WHY A SEPARATE JSON PATH AND NOT A BIGGER REGEX
 * ----------------------------------------------
 * A JSON member is `"key":"value"`. The text rule needs `\\s*[:=]\\s*` straight
 * after the key, and a `"` sits in between, so `{"api_key":"secret"}` walked
 * through the text path untouched (measured: the input came back byte-identical).
 * Patching that with an optional quote in the separator gap also fires on ordinary
 * prose - any `"word":` in a sentence - and still cannot see an array of objects
 * or a nested member. Parsing gets the KEY right by construction, at any depth,
 * and leaves every non-JSON string to the text path untouched.
 *
 * WHY THE WHOLE-STRING GATE WAS NOT ENOUGH
 * -----------------------------------------
 * Requiring the WHOLE string to parse left two measured leaks, because a query is
 * a sentence and a payload pasted into one is neither the whole string nor valid:
 *  - `see {"api_key":"secret"} for details` - a fragment in prose.
 *  - `{"api_key":"secret",` - a payload truncated in transit or by a log line.
 * Both came back byte-identical, canary and all, and telemetry stores the preview
 * permanently. So the path now works on a REGION: the first `{` / `[` through its
 * matching closer, or through the end of the string when it was never closed.
 *
 * WHY IT IS STILL CONSERVATIVE
 * ----------------------------
 *  - A region is only rewritten when it really parses - as given, or after a
 *    trailing comma was dropped or an unclosed container was closed - AND the
 *    walk found a credential in it. Text that is not JSON is returned untouched.
 *  - When nothing matched, the ORIGINAL bytes of the region are kept, not a
 *    re-serialisation. So `{"a": 1,  "b":2}` keeps its spacing and a redactor
 *    that has nothing to do cannot reformat an operator's payload.
 *  - Only a region that actually changed is re-serialised, which is the one
 *    visible consequence: a malformed payload that carried a credential comes
 *    back canonically closed. Refusing to redact it would mean storing it.
 *  - A parse failure, a non-container result or any thrown error is a no-op: the
 *    text path is the fallback, and `redactCredentials` never throws.
 */
/**
 * A JSON member whose VALUE IS A DOUBLE-QUOTED STRING, with the key's own
 * surrounding quotes INDEPENDENTLY optional.
 *
 * WHY A TEXTUAL FALLBACK AT ALL, WHEN THERE IS A STRUCTURAL WALK
 * -------------------------------------------------------------
 * Measured on 2026-10-14, four JSON-member shapes came back from
 * `redactJsonCredentials` BYTE-IDENTICAL, canary and all:
 *   A1  `api_key":"S`   - no opening brace, so the container scan never engaged.
 *   A2  `api_key":"S}`  - as A1, plus a trailing brace.
 *   A8  `"api_key":"S`  - opening quote, no closing brace.
 *   A5  `{"api_key":"S\"} tail`
 *                       - an UNTERMINATED string literal. `redactJsonRegions`
 *                         only rewrites a region that really parses, so this one
 *                         was never rewritten and never fell through to anything.
 * The text rule cannot catch them either: `KEY_VALUE_PATTERN` requires
 * `\s*[:=]` directly after the key, and in every one of the four a `"` sits in
 * that gap.
 *
 * SO THIS IS A FALLBACK, NOT A REPLACEMENT
 * --------------------------------------
 * It runs AFTER the structural pass, on its output. The structural path is what
 * handles non-string values, nesting and arrays, and its byte-preservation
 * property - a payload with nothing to redact is returned untouched rather than
 * re-serialised - is unchanged. On text the structural pass already cleaned, this
 * pattern re-matches `"api_key":"<redacted>"` and rewrites it to the SAME bytes,
 * which is what makes the whole thing idempotent.
 *
 * THE TWO VALUE ALTERNATIVES, AND WHY ORDER IS LOAD-BEARING
 * -------------------------------------------------------
 * BOTH ALTERNATIVES ARE BOUNDED TO A SINGLE LINE, and the set of characters
 * that counts as "a line" is defined ONCE, in {@link LINE_BREAK_SOURCE}, and is
 * used both to build the negated class and to build the terminator lookahead.
 * That single source is the whole point: an earlier revision excluded only `\n`
 * while the terminator was `$`, and the two disagreed about `\r`, U+2028, U+2029,
 * U+000B and U+000C. Every one of those was a real cross-line leak.
 *
 * WHY THE DISAGREEMENT LEAKED, NOT MERELY MISFORMATTED
 * ---------------------------------------------------
 * With only `\n` excluded, a lone `\r` as the separator let an unterminated
 * member on line 1 consume line 2's KEY NAME, leaving line 2's credential in
 * cleartext with no key left to match on - byte-for-byte the original defect:
 *     in  api_key":"CANARY\rtoken":"CANARY\rend
 *     out api_key":"<redacted>":"CANARY\rend      <- 2nd canary survived to disk
 * Worse, simply adding the missing characters to the class would NOT have been
 * enough: the terminator has to be a LOOKAHEAD over the same set, not `$`. If the
 * class excludes a character that `$` does not treat as a line end, a value
 * containing it simply stops matching and the member is left ENTIRELY unredacted
 * - a worse outcome than a mangled one. So both halves are now generated from one
 * constant and cannot drift apart again.
 *
 *  1. A properly CLOSED `"..."`, escape-aware so an escaped `\"` inside a value
 *     cannot end it early. Tried FIRST, so it wins whenever a closing quote
 *     exists LATER ON THE SAME LINE - which is what keeps `{"token":"abc",
 *     "other":1}` redacting only `"abc"` instead of swallowing the sibling field.
 *  2. An UNTERMINATED value running to the end of THAT line, asserted by
 *     {@link LINE_BREAK_LOOKAHEAD} rather than by `$`. This exists solely to kill
 *     A5, where no closing quote exists at all. The terminator is a lookahead, so
 *     the line break itself is NOT consumed and the separator byte survives into
 *     the output untouched. The trailing `\\?` admits a single DANGLING BACKSLASH
 *     at the end of the value: without it, a line whose value ends in `\` matched
 *     NEITHER alternative, because the escape group needs a following character
 *     and `.` cannot cross a line break. That was a silent total leak.
 *
 * THE CAPTURE GROUPS ARE LOAD-BEARING
 * ---------------------------------
 * The two optional quotes are CAPTURED (`(["'])?`), not merely matched, because
 * the replacement re-emits them. Emitting a fixed `"` would rewrite the input
 * into well-formed JSON it never contained, which is a corruption of an operator's
 * own text; re-emitting what was captured makes the pass byte-preserving on
 * everything it does not have to change. Capture order is therefore fixed at
 * (1) opening quote, (2) key, (3) closing quote, and the value is non-capturing so
 * it cannot shift them.
 *
 * The KEY'S OWN CLOSING QUOTE is tried AFTER the whitespace that may follow the
 * key, not before it. With the group in the earlier position a member whose key
 * sat at the end of a line and whose closing quote was on the next line matched
 * nothing at all and leaked, while the text rule redacted the very similar
 * `api_key` + newline + `: value` - an inconsistency a reader would rightly call
 * a bug. The position moved, not the capture order, so the replacement callback
 * is unchanged.
 *
 * It now lives in the branch that HAS a closing quote:
 *     (?: GAP* (["']) GAP* | GAP* ) : GAP* "
 * The second branch is the no-quote form. Splitting them this way does two things.
 * It keeps capture (3) the closing quote, so the callback is still correct, and it
 * stops the engine from re-splitting a whitespace run between two adjacent gaps -
 * which is where the quadratic blowup in {@link GAP_CHAR_CLASS} came from. One
 * branch has the quote and therefore a hard boundary to stop at; the other is a
 * single class followed by a required `:`.
 *
 * EVERY gap between the key and the value uses {@link KEY_GAP}. There are four of
 * them - key to closing quote, closing quote to colon, colon to value - and two
 * rounds of fixing one position while leaving another on bare `\s` is exactly how
 * `"api_key"` + NEL + `: "value"` shipped still leaking a COMPLETE credential
 * through the real trace store. If a gap is ever added, it comes from the same
 * constant as the others.
 *
 * THE TRADE-OFF IN ALTERNATIVE 2, STATED PLAINLY
 * ----------------------------------------------
 * When the string literal is unterminated, everything after the opening quote on
 * that line - for A5 that is `} tail` - is genuinely AMBIGUOUS: nothing in the
 * bytes says where the value would have ended. It IS consumed and replaced.
 * That is deliberate. The alternative is to decline to redact, which means the
 * canary is what gets stored instead; a mangled `}` and a lost word are a
 * cosmetic cost, a surviving credential is not. This only triggers on input that
 * is already not valid JSON.
 */
/**
 * THE SET OF CHARACTERS THAT COUNTS AS A LINE BREAK, ONCE.
 *
 * This is the Unicode STerm set - the line boundaries that Python's
 * `str.splitlines` and the Unicode text-segmentation definition agree on - not a
 * hand-picked subset of the ones JavaScript happens to stop at:
 *
 *   \n \r        CR, LF                      (JS line terminators)
 *   \u2028 \u2029 LS, PS                      (JS line terminators)
 *   \v \f        VT, FF                      (not JS terminators)
 *   \u0085       NEL, "next line"            (a splitlines boundary)
 *   \u001c \u001d \u001e  FS, GS, RS           (a splitlines boundary)
 *
 * The four JS terminators are the minimum, because those are the ones the `m`
 * flag's `$` stops at. The rest are the deliberate, conservative direction: a
 * line break we invent can only cause a value to be redacted sooner, whereas a
 * line break we fail to recognise lets a credential through. The residue left by
 * that argument was real - a previous revision of this file listed only the
 * first six, so the cross-line defect was still reachable with NEL, FS, GS or RS
 * as the separator instead of a newline. Widening the constant is the whole fix,
 * and the single-source-of-truth invariant below is what makes it a one-line
 * change rather than a hunt through four different places.
 *
 * NOT included, deliberately: NUL, BEL, TAB, SPACE, BS and ESC. None of them
 * ends a line by anyone's definition, and they are overwhelmingly common inside
 * real payloads. Treating TAB as a line break would split ordinary log lines in
 * two and redact only the first half of a credential. They are disclosed as a
 * limit rather than silently fixed.
 *
 * The value class and the terminator lookahead are BOTH built from this string.
 * That is the invariant the last two defects were really about - two hand-written
 * lists of "what ends a line" that were allowed to disagree.
 */
const LINE_BREAK_SOURCE = "\\n\\r\\u2028\\u2029\\v\\f\\u0085\\u001c\\u001d\\u001e";

/**
 * Any character legal inside a JSON string literal on a SINGLE LINE: not the
 * closing quote, not a backslash, and not a line break.
 */
const STRING_CHAR_CLASS = `[^"\\\\${LINE_BREAK_SOURCE}]`;

/**
 * Any character that may follow a BACKSLASH. Deliberately WIDER than
 * {@link STRING_CHAR_CLASS} in exactly one way: `"` and `\` are legal here,
 * because `\"` is an escaped quote and not the end of the value. It is
 * deliberately NARROWER in that a line break is still refused.
 *
 * This second class exists because of a real defect. The escape group used to be
 * `\\.` - backslash plus `.` - and JavaScript's `.` matches `\v` and `\f` even
 * though the value class excluded them. A value ending in a backslash followed by
 * a vertical tab was therefore consumed as `\` + escaped-char, walked straight
 * past the line break and ate the next key, reproducing the original cross-line
 * leak. Two classes, because the two positions have two different legal sets.
 */
const ESCAPED_CHAR_CLASS = `[^${LINE_BREAK_SOURCE}]`;

/**
 * End of a line, asserted WITHOUT consuming the break. Using a lookahead rather
 * than `$` is what lets {@link LINE_BREAK_SOURCE} include characters that the `m`
 * flag does not consider line terminators; a consumed terminator would also eat
 * the separator byte and change the caller's text for no reason.
 */
const LINE_BREAK_LOOKAHEAD = `(?=[${LINE_BREAK_SOURCE}]|$)`;

/**
 * A gap built from {@link GAP_CHAR_CLASS}, which is defined next to the text rule
 * because the text rule needed it first. Used in every position between a key and
 * its value - key to closing quote, closing quote to colon, colon to value - so no
 * position can be left behind on a different rule from the others.
 */
const KEY_GAP = `${GAP_CHAR_CLASS}*`;

/**
 * THE ONE THING BOUNDING A VALUE TO A LINE COSTS, STATED PLAINLY
 * -----------------------------------------------------------
 * `api_key":"QQ<SEP>ZZ" tail`, where `<SEP>` is a raw line break sitting INSIDE an
 * otherwise-quoted value, is redacted as `api_key":"<redacted>"<SEP>ZZ" tail`.
 * The head of the credential is gone; the tail survives with no key to hang on.
 *
 * This is not an oversight to be tidied away - it is the arithmetic of the fix.
 * An unterminated member has to be bounded somehow, and the only two choices are
 * the two failures the previous two rounds each shipped: span the break and eat
 * the NEXT MEMBER'S KEY (defect F1, a credential survives with its key consumed)
 * or stop at the break and leave the remainder (this, a credential tail survives).
 * Bounding is still the right choice, because the F1 variant destroys the ability
 * to match the remainder at all, whereas this one at least keeps every subsequent
 * member matchable. Both leaves of that trade-off are pinned by tests in
 * tests/cluster-16-redaction.test.ts and listed in docs/REPORT-CLUSTER.md.
 *
 * It only bites malformed input carrying a RAW break inside a string. For
 * well-formed JSON the break is escaped (`"C\nD"`) and the structural pass
 * redacts the whole value before this fallback ever runs.
 */

const FRAGMENT_MEMBER_PATTERN = new RegExp(
  `(["'])?\\b(${SECRET_KEY_ALTERNATION})\\b(?:${KEY_GAP}(["'])${KEY_GAP}|${KEY_GAP}):${KEY_GAP}"(?:${STRING_CHAR_CLASS}*(?:\\\\${ESCAPED_CHAR_CLASS}${STRING_CHAR_CLASS}*)*"|${STRING_CHAR_CLASS}*(?:\\\\${ESCAPED_CHAR_CLASS}${STRING_CHAR_CLASS}*)*\\\\?${LINE_BREAK_LOOKAHEAD})`,
  "gim",
);

/**
 * The SOURCE TEXT of every pattern this module builds, exported so the
 * line-boundary invariant can be TESTED rather than reviewed.
 *
 * Seven defects in a row (F1, F1b, F1c, F1d, F1e, F1f and the four declared
 * shapes) all had one cause: somewhere a hand-written decision about what a line
 * boundary is disagreed with the others. Each was found by a person reading the
 * file, which means the seventh was found the same way and there is no reason to
 * expect an eighth to behave differently. This export turns that convention
 * into a check.
 *
 * The check is NOT "the source contains no `\s`". After interpolation `\s` is
 * still there, because it is one MEMBER of the shared set rather than a separate
 * decision - that is fine and is the whole point of a shared set. The check is
 * that every `\s` sits INSIDE a character class. A `\s` inside `[...]` is one
 * of the ten boundaries, agreeing with every other `\s` by construction. A bare
 * `\s` or `\s*` or `\s+` is a SEPARATE, hand-typed decision about the same
 * concept - and that is what F1e and F1f were.
 *
 * `PEM_PATTERN` is `[\s\S]` by definition: a PEM block spans newlines on
 * purpose and it never decides where a credential value ends. It passes the
 * same check as everything else, because its `\s` is INSIDE a character class
 * like all the others.
 */
export const PATTERN_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  KEY_VALUE_PATTERN: KEY_VALUE_PATTERN.source,
  BEARER_PATTERN: BEARER_PATTERN.source,
  PEM_PATTERN: PEM_PATTERN.source,
  AWS_PATTERN: AWS_PATTERN.source,
  GITHUB_PATTERN: GITHUB_PATTERN.source,
  SLACK_PATTERN: SLACK_PATTERN.source,
  JWT_SHAPE_PATTERN: JWT_SHAPE_PATTERN.source,
  FRAGMENT_MEMBER_PATTERN: FRAGMENT_MEMBER_PATTERN.source,
  SECRET_VALUE,
});

export function redactJsonCredentials(raw: string): string {
  if (typeof raw !== "string" || raw === "") return raw;
  try {
    // The structural pass runs FIRST and alone decides well-formed JSON, so the
    // existing exact behaviour for a real payload is preserved. The gate is no
    // longer an early RETURN: a member with no `{` / `[` around it at all (A1, A2,
    // A8) has no region to walk, but it still has to reach the fragment pass, so
    // the base for that pass is the input itself rather than a scan result.
    const structural =
      raw.indexOf("{") < 0 && raw.indexOf("[") < 0 ? raw : redactJsonRegions(raw);
    // Key quotes are RE-EMITTED rather than normalised, so the surrounding text is
    // preserved verbatim; only the VALUE is replaced. An optional group that did
    // not participate captures `undefined`, which a template literal would
    // stringify into the literal text "undefined" - so both are coalesced to "".
    return structural.replace(
      FRAGMENT_MEMBER_PATTERN,
      (_match, openQuote: string | undefined, key: string, closeQuote: string | undefined) =>
        `${openQuote ?? ""}${key}${closeQuote ?? ""}:"${REDACTED}"`,
    );
  } catch {
    return raw; // NEVER THROWS: a query is arbitrary text.
  }
}

/** Where one candidate container sits in the input, and what would close it. */
interface JsonRegion {
  /** Always the offset of the opening `{` / `[`. */
  start: number;
  /** Exclusive. The input length when the container was never closed. */
  end: number;
  /**
   * The closers that would have balanced the region, innermost first - the order
   * a repair has to append them in. Empty when the region closed on its own.
   */
  closers: string;
}

/**
 * Measure the container that starts at `start`.
 *
 * String-aware, because inside a container a brace is a CHARACTER when it sits in
 * a string literal: `"a}b"` must not end the region, or a value could smuggle the
 * scanner out of the object it is in.
 *
 * A closer that does not match the innermost opener ends the region one character
 * EARLIER rather than rejecting it. That hands the repair ladder a prefix it can
 * close properly - so `{"token":"x","a":[1,2}` is read as the object it obviously
 * is - instead of a container it would have to throw away with the credential in
 * it.
 */
function scanJsonRegion(src: string, start: number): JsonRegion {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    const closer = CLOSERS[ch];
    if (closer !== undefined) {
      stack.push(closer);
      continue;
    }
    if (ch !== "}" && ch !== "]") continue;
    if (stack[stack.length - 1] === ch) {
      stack.pop();
      if (stack.length === 0) return { start, end: i + 1, closers: "" };
    } else {
      return { start, end: i, closers: [...stack].reverse().join("") };
    }
  }
  return { start, end: src.length, closers: [...stack].reverse().join("") };
}

/**
 * Drop the trailing commas a sloppy or truncated payload leaves behind, so
 * `{"a":1,}` can be read as `{"a":1}`.
 *
 * Only commas at the very end, and only as many as are there. The point is to
 * make a payload parseable, never to rewrite what it says.
 */
function stripTrailingCommas(text: string): string {
  let end = text.trimEnd().length;
  while (end > 0 && text[end - 1] === ",") end -= 1;
  return text.slice(0, end);
}

/** What a candidate region turned out to be. */
type RegionOutcome =
  /** Parsed, and there is no credential in it: keep the original bytes. */
  | { kind: "unchanged" }
  /** Parsed, and the walk rewrote it: splice `text` over the region. */
  | { kind: "replaced"; text: string }
  /** Not JSON by any reading tried: leave every byte alone. */
  | { kind: "unparseable" };

/**
 * Walk one region structurally and say what to do with it.
 *
 * The repair ladder is bounded and ordered: the text as given, the text with its
 * trailing commas dropped, and each of those with the missing closers appended.
 * A repair can only make a payload PARSE - it never adds a member - so every
 * member the walk can see is a member the text already had, which is why adding
 * the repairs cannot invent a finding.
 */
function redactJsonRegion(text: string, closers: string): RegionOutcome {
  const withoutCommas = stripTrailingCommas(text);
  const candidates = closers === ""
    ? [text, withoutCommas]
    : [text, withoutCommas, text + closers, withoutCommas + closers];

  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== "object") continue;

    let result: JsonWalkResult;
    try {
      result = redactJsonValue(parsed, 0);
    } catch {
      return { kind: "unparseable" };
    }
    // Sound to stop here: the remaining candidates only append closers, which
    // cannot add a member, so they cannot change this answer.
    if (!result.changed) return { kind: "unchanged" };

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(result.value);
    } catch {
      return { kind: "unparseable" };
    }
    // A value JSON.stringify refuses must not become `undefined` in a stored
    // preview; the text path is the better fallback.
    if (typeof serialized !== "string") return { kind: "unparseable" };
    return { kind: "replaced", text: serialized };
  }
  return { kind: "unparseable" };
}

/**
 * Redact every JSON container in `src`, leaving all other bytes alone.
 *
 * THE SCAN IS DELIBERATELY LAZY ABOUT STRINGS AT THE TOP LEVEL
 * ----------------------------------------------------------
 * Where a container BEGINS the text is prose, and nothing says whether an earlier
 * `"` opened a string, so the next `{` / `[` is taken at face value. That errs
 * toward FINDING a container, and the cost of a wrong guess is bounded: text that
 * is not JSON is returned untouched. Inside a container the scan is string-aware,
 * because there a brace really is structure.
 */
function redactJsonRegions(src: string): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0;
  let budget = MAX_JSON_SCAN_STEPS;
  let open = src.indexOf("{");
  const bracket = src.indexOf("[");
  if (open < 0 || (bracket >= 0 && bracket < open)) open = bracket;

  while (open >= 0) {
    if (budget <= 0) break;
    const region = scanJsonRegion(src, open);
    budget -= region.end - region.start;
    const outcome = redactJsonRegion(src.slice(region.start, region.end), region.closers);

    if (outcome.kind === "replaced") {
      edits.push({ start: region.start, end: region.end, text: outcome.text });
      cursor = region.end;
    } else if (outcome.kind === "unchanged") {
      // A well-formed container with nothing to redact. Its interior was already
      // walked, so there is nothing nested left inside it to look for.
      cursor = region.end;
    } else {
      // Not JSON. Step INSIDE it: a real payload can be nested in broken text,
      // and refusing to look is how a credential survives.
      cursor = region.start + 1;
    }

    const nextBrace = src.indexOf("{", cursor);
    const nextBracket = src.indexOf("[", cursor);
    open = nextBrace < 0 ? nextBracket
      : nextBracket < 0 ? nextBrace
      : Math.min(nextBrace, nextBracket);
  }

  // The overwhelmingly common outcome, and the one that must stay byte-identical.
  if (edits.length === 0) return src;

  let out = "";
  let at = 0;
  for (const edit of edits) {
    out += src.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + src.slice(at);
}

/**
 * Replace every credential-shaped substring with the value gone and the key kept.
 *
 * Order is load-bearing and is not alphabetical:
 *  0. A whole-string JSON payload is handled STRUCTURALLY first, and its output
 *     is then fed to the text rules below so a token-shaped secret inside a JSON
 *     string value is still caught. See {@link redactJsonCredentials}.
 *  1. PEM blocks first - they are multi-line and contain `-----BEGIN ... PRIVATE
 *     KEY-----`, which the key=value rule would otherwise half-redact.
 *  2. JWT triples, then the fixed-prefix tokens, then a bare `Bearer <token>`.
 *  3. `key = value` LAST, so it cleans up whatever the earlier rules left.
 */
export function redactCredentials(raw: string): string {
  if (typeof raw !== "string" || raw === "") return "";

  let out = redactJsonCredentials(raw);

  out = out.replace(PEM_PATTERN, REDACTED);

  out = out.replace(JWT_SHAPE_PATTERN, (match) => (looksLikeJwt(match) ? REDACTED : match));
  out = out.replace(AWS_PATTERN, REDACTED);
  out = out.replace(GITHUB_PATTERN, REDACTED);
  out = out.replace(SLACK_PATTERN, REDACTED);
  out = out.replace(BEARER_PATTERN, (_match, scheme: string) => `${scheme} ${REDACTED}`);

  // The KEY is kept so the row stays diagnosable; only the value goes.
  out = out.replace(KEY_VALUE_PATTERN, (_match, key: string) => `${key}=${REDACTED}`);

  return out;
}

/**
 * Hard-truncate on CODE POINTS, not UTF-16 units, so a surrogate pair is never
 * cut in half and the stored preview is always valid text.
 */
export function hardTruncate(text: string, max: number): string {
  if (typeof text !== "string") return "";
  const points = Array.from(text);
  if (points.length <= max) return text;
  if (max <= ELLIPSIS_LENGTH) return points.slice(0, Math.max(0, max)).join("");
  return points.slice(0, max - ELLIPSIS_LENGTH).join("") + "...";
}

const ELLIPSIS_LENGTH = 3;

export interface SanitizedQuery {
  /** sha256 of the RAW query, hex. Comparable, not recoverable. */
  hash: string;
  /** The raw query, credential-redacted and then hard-truncated. */
  preview: string;
}

/**
 * The ONLY way a query becomes something storable.
 *
 * Redaction happens BEFORE truncation, so a credential cannot survive by being
 * pushed past the preview limit - the credential is removed from the whole string
 * first and the limit is applied to what is left.
 */
export function sanitizeQueryForTelemetry(raw: string): SanitizedQuery {
  const subject = typeof raw === "string" ? raw : "";
  return {
    hash: sha256Hex(subject),
    preview: hardTruncate(redactCredentials(subject), QUERY_PREVIEW_MAX_CHARS),
  };
}

/* -------------------------------------------------------------------------- */
/* recording                                                                   */
/* -------------------------------------------------------------------------- */

export interface SearchTelemetryEntry {
  /** ISO-8601 stamp. Generated once per call when absent. */
  at?: string | undefined;
  project?: string | null | undefined;
  scope: string;
  /** The RAW query. It is hashed and redacted here and never stored as given. */
  query: string;
  candidate_count: number;
  returned_count: number;
  pool_size: number;
  latency_ms: number;
  top_relevance?: string | null | undefined;
  no_hit_reason?: string | null | undefined;
  no_hit_code?: string | null | undefined;
}

const INSERT_SQL = `INSERT INTO search_telemetry
  (at, project, scope, query_hash, query_preview, candidate_count, returned_count,
   pool_size, latency_ms, top_relevance, no_hit_reason, no_hit_code)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Record one search. Respects `BLACKBIRD_TELEMETRY=off`.
 *
 * NEVER THROWS, BY DESIGN. A search that returns its hits is the product; a
 * search that also wrote a telemetry row is a nicety. If the insert fails - the
 * table is missing on a half-migrated file, the disk is full, a lock is held -
 * the row is lost and the search is untouched. That is why there is no try/catch
 * at the call site: there is nothing to catch.
 *
 * The write is a single auto-committed INSERT on purpose. A caller that already
 * holds a transaction should know that a failure here is swallowed rather than
 * propagated into that transaction's rollback.
 *
 * `env` is injectable so tests never read or mutate `process.env`.
 */
export function recordSearch(
  db: DatabaseSync,
  entry: SearchTelemetryEntry,
  env: Record<string, string | undefined> = process.env,
): void {
  if (telemetryDisabled(env)) return;
  try {
    const { hash, preview } = sanitizeQueryForTelemetry(entry.query);
    db.prepare(INSERT_SQL).run(
      typeof entry.at === "string" && entry.at !== "" ? entry.at : new Date().toISOString(),
      entry.project ?? null,
      String(entry.scope),
      hash,
      preview,
      Number(entry.candidate_count),
      Number(entry.returned_count),
      Number(entry.pool_size),
      Number(entry.latency_ms),
      entry.top_relevance ?? null,
      entry.no_hit_reason ?? null,
      entry.no_hit_code ?? null,
    );
  } catch {
    // Swallowed on purpose. See the note above: telemetry must never be able to
    // break a search, and a silent drop is the correct failure mode for an
    // observability row. Nothing is logged - see the module header.
  }
}

/**
 * Keep the newest `keep` rows and report how many were removed.
 *
 * "Newest" is the autoincrement `id`, which is monotonic and therefore a
 * trustworthy clock for this table. A non-integer or non-finite request falls
 * back to the documented default rather than failing a maintenance call, and a
 * request below 1 is raised to 1: `keep = 0` would mean "delete every
 * observation", which is never what a caller passing a small number intends.
 */
export function trimTelemetry(db: DatabaseSync, keep = 500): number {
  const requested =
    typeof keep === "number" && Number.isFinite(keep) ? Math.trunc(keep) : 500;
  const bounded = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, requested));
  const result = db
    .prepare(
      `DELETE FROM search_telemetry
       WHERE id NOT IN (SELECT id FROM search_telemetry ORDER BY id DESC LIMIT ?)`,
    )
    .run(bounded);
  return Number(result.changes);
}