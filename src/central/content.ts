/**
 * Canonical cross-system identity, hashing and redaction for the DISTRIBUTED
 * persistence work (TASK Phase 1 / Phase 3 / Phase 6 / Phase 9).
 *
 * This module is the ONE place that decides what "the same memory" means to
 * BlackBird DB Cluster. Two independent systems have to agree on it:
 *
 *   - the CENTRAL BlackBird SQLite store, which owns the canonical rows, and
 *   - the LOCAL store (SQLite), which is a materialized projection of them.
 *
 * If the two systems compute identity differently, the projection produces
 * duplicate rows for one memory and `bb_duplicates_total` silently grows. That
 * is a correctness bug, not a cosmetic one, so identity lives here alone.
 *
 * WHY A NEW MODULE AND NOT AN EDIT TO `src/core/text.ts`
 * ----------------------------------------------------
 * `src/core/text.ts` predates this work and is imported by every existing core
 * module. Its `contentHash` is `sha256(canonicalJson(record-without-timestamp))`,
 * which is the LOCAL record's identity. The distributed system needs a
 * DIFFERENT identity - one that survives a formatting-only edit, is identical on
 * two different machines, and is computable from a payload that has not become a
 * record yet (a webhook candidate, say). Changing `contentHash` would silently
 * re-key all 146 real records in `data/blackbird.db`; the contract forbids that
 * (`DISTRIBUTED-CONTRACT.md` §0.2, §0.3). So this is additive: `text.ts` is
 * untouched and still the local hash.
 *
 * The local hash and the central hash are BOTH still computed - the central one
 * lands in `bb_memory.content_hash` / `local_memory_state.content_hash` and is
 * what `bb_hash_mismatches` compares. They are different values on purpose.
 *
 * NO RUNTIME DEPENDENCIES: `node:crypto` via `../core/text.ts` only.
 */

import { sha256Hex } from "../core/text.ts";
import { REDACTED, SECRET_KEYS, looksLikeJwt } from "../core/telemetry.ts";

/**
 * Version tag for the canonical hash definition below.
 *
 * This is a HASHING CONTRACT, not a code version. If `normalizedContent` or the
 * `idempotencyKey` encoding ever changes, every `content_hash` already stored in
 * the remote store and in `local_memory_state` becomes un-comparable with newly computed
 * ones, and the projection will treat one memory as two. So the definition is
 * frozen under this tag: changing it requires a migration that re-hashes every
 * row, exactly like changing a database column type does. `memory_key` is the one
 * value that is versioned separately, by `MEMORY_KEY_MAX_CHARS`.
 */
export const CENTRAL_CONTENT_VERSION = "bb-central-content-1";

/** `memory_key` is `VARCHAR(224)` centrally and indexed; 200 leaves room for `kind:`. */
export const MEMORY_KEY_MAX_CHARS = 200;

/** Returned instead of an empty semantic key. A memory is never nameless. */
export const UNTITLED_MEMORY_KEY = "untitled";

/**
 * Redaction is not an optional preprocessing step, it is a PRECONDITION of the
 * hash. Order matters and is not reversible: if a hash were taken over
 * un-redacted content and the redacted content were stored, the stored hash
 * would not describe the stored bytes and `bb_hash_mismatches` would fire
 * forever. If the hash were taken over redacted content and the RAW content
 * stored, the secret would be on disk. Every central write therefore runs
 * `redactContent` FIRST and hashes its output.
 */
export const REDACTION_ORDER_NOTE =
  "redactContent MUST run before any centralContentHash / idempotencyKey call. Redaction is a precondition of the hash, " +
  "not a filter applied afterwards: a hash computed over un-redacted content would not describe the bytes actually " +
  "persisted, and a hash computed over redacted content with raw content stored would leak the secret to disk. Every " +
  "caller in src/central/adapter and src/central/pipeline redacts first and hashes the redacted result.";

/* ========================================================================== */
/* Content normalization                                                        */
/* ========================================================================== */

/**
 * Collapse every whitespace run to one space and trim. Shared by both content
 * forms so they cannot disagree about what "collapsed" means.
 *
 * `\s` covers space, tab, CR, LF, FF, VT and (in JS) the Unicode space
 * separators, so a value pasted from a browser or a Windows shell normalizes
 * identically on both machines that hash it.
 */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * NFC + collapsed whitespace + trimmed. Casing PRESERVED, so this stays a thing
 * a human can read in a UI.
 *
 * NFC (not NFD) and not NFKC: the value is stored in `bb_memory.normalized_content`
 * and must round-trip into the local SQLite `records` table, which holds the
 * author's exact text. A compatibility normalization would silently rewrite CJK
 * and full-width characters in stored user data. Only composition is applied, so
 * an "é" typed as `e` + combining acute becomes the single code point a reader
 * expects, and nothing else changes.
 */
export function normalizedContent(title: string, body: string): string {
  return collapse(`${title}\n\n${body}`.normalize("NFC"));
}

/**
 * `title + "\n\n" + body`, NFC, with each side trimmed but INTERNAL whitespace
 * preserved.
 *
 * This is the FTS-facing and change-detecting form. Two deliberate differences
 * from `normalizedContent`, both of which the contract's one-line summary
 * ("whitespace-collapsed") understates:
 *
 *  1. Internal newlines survive. A memory that stores a config snippet, a stack
 *     trace or a diff is meaningless flattened onto one line, and this form is
 *     what gets indexed and what a reader is shown. Collapsing it would make
 *     `bb_memory.content` hold text that never existed in any form the author
 *     wrote, and would make `canonicalContentHash` blind to exactly the kind of
 *     edit - reindentation, a rewrapped paragraph - that an adapter must be able
 *     to distinguish from a substantive rewrite.
 *  2. The two sides are trimmed separately, so a trailing newline in `title`
 *     cannot produce three consecutive newlines and silently shift the body.
 *
 * The separator is explicit so a title ending in punctuation cannot merge into
 * the body and create a token boundary the local FTS5 index would disagree with.
 */
export function canonicalContent(title: string, body: string): string {
  return `${title.normalize("NFC").trim()}\n\n${body.normalize("NFC").trim()}`;
}

/**
 * THE cross-system comparable hash: `sha256Hex(normalizedContent(...))`.
 *
 * THE ONLY hash both sides may compare. Whitespace-only and Unicode-composition
 * differences between the writer's machine and the reader's machine do not
 * change it, so a projection that re-reads the same memory cannot invent a
 * second row for it.
 *
 * NOTE this is NOT `contentHash` from `../core/text.ts`, which hashes canonical
 * JSON and therefore changes when any unrelated field changes. See the module
 * header.
 */
export function centralContentHash(title: string, body: string): string {
  return sha256Hex(normalizedContent(title, body));
}

/**
 * `sha256Hex(canonicalContent(...))`.
 *
 * Distinguishes whitespace-only churn from real change: two texts that normalize
 * to the same `centralContentHash` but differ in layout have different
 * `canonicalContentHash` values. That is what lets the adapter report "same
 * memory, cosmetically different" instead of silently overwriting, and it is why
 * the layout-preserving form is kept alongside the lossy one rather than being
 * thrown away after hashing.
 */
export function canonicalContentHash(title: string, body: string): string {
  return sha256Hex(canonicalContent(title, body));
}

/* ========================================================================== */
/* Semantic key                                                                 */
/* ========================================================================== */

/**
 * `<kind>:<normalized title>` - the human-meaningful half of a memory's
 * identity.
 *
 * Normalization, in this exact order:
 *   1. NFKC  - fold compatibility variants so a full-width or ligature title
 *              written by one keyboard cannot become a second memory.
 *   2. lower - case folding, because "Deploy to prod" and "deploy to prod" are
 *              the same decision.
 *   3. `[^a-z0-9]+` -> `:` - everything that is not an ASCII alphanumeric
 *              becomes a separator. NFKC has already turned non-ASCII
 *              compatibility forms into ASCII, so this does not silently empty a
 *              CJK title, it reduces it to `untitled`-class noise - which is
 *              WHY step 4's empty rule matters and is tested.
 *   4. trim `:` then collapse `:` runs - no leading/trailing/doubled separators.
 *   5. truncate to 200 chars - matches `MEMORY_KEY_MAX_CHARS` and the
 *              `VARCHAR(224)` the contract allocates (224 - len("snapshot:") = 217).
 *
 * Order 3 before 4 is load-bearing: `[^a-z0-9]+` already collapses a run of
 * separators into ONE `:`, so step 4's collapse is belt-and-braces for inputs
 * reaching it by another path. Both are kept so the invariant holds even if the
 * character class is widened later.
 *
 * The empty case is real, not hypothetical: a title written entirely in Chinese
 * or Japanese produces an empty normalized title under rule 3, because CJK
 * ideographs are neither ASCII letters nor digits. Such a memory still needs a
 * stable key, so it gets `untitled` - and it still gets its real identity from
 * `centralContentHash`, which is content-derived and never empty.
 */
export function memoryKey(kind: string, title: string): string {
  return `${kind}:${normalizeTitleForTest(title)}`;
}

/**
 * The title half of `memoryKey`, exported so the normalization ORDER above can be
 * pinned by a test without the test reimplementing it (a reimplementation would
 * be free to drift from this one, which is the exact failure the pinning is
 * meant to catch).
 */
export function normalizeTitleForTest(title: string): string {
  const folded = title.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, ":");
  const trimmed = folded.replace(/^:+/, "").replace(/:+$/, "").replace(/:{2,}/g, ":");
  const truncated = trimmed.slice(0, MEMORY_KEY_MAX_CHARS).replace(/:+$/, "");
  return truncated.length === 0 ? UNTITLED_MEMORY_KEY : truncated;
}

/* ========================================================================== */
/* Idempotency                                                                  */
/* ========================================================================== */

/**
 * The semantic identity of a memory: who wrote it, for what project/session,
 * of what type, under which key, with what content.
 *
 * `memoryKey` and `normalizedContent` are both carried because they are computed
 * from the same input but answer different questions: the key is the topic, the
 * content is the statement. Two writes of the same topic with different text are
 * DIFFERENT identities (they become versions), which is why content is here.
 */
export interface SemanticIdentity {
  tenantId: string;
  scope: "project" | "global";
  projectId: string;
  sessionId: string;
  memoryType: string;
  memoryKey: string;
  normalizedContent: string;
}

/**
 * Encode one field unambiguously as `<byteLength>:<value>`.
 *
 * Length-PREFIXED, not merely separated. A naive `"a" + "|" + "bc"` join makes
 * `("a","bc")` and `("ab","c")` produce the SAME string, so two different
 * memories would share an idempotency key and the second write would be
 * discarded as a duplicate of the first. With the length prefix the two produce
 * `3:a|2:bc` and `2:ab|1:c` - different strings, different keys. That case is
 * an actual test, not a hypothetical.
 *
 * Length is the UTF-8 BYTE length, matching how `sha256Hex` encodes it, so the
 * encoding is unambiguous for non-ASCII values too.
 */
function lengthPrefixed(value: string): string {
  return `${Buffer.byteLength(value, "utf8")}:${value}`;
}

/**
 * Stable idempotency key for a semantic identity.
 *
 * This value is what makes at-least-once delivery safe (TASK Phase 6): the same
 * logical write, delivered twice - by a webhook retry, a crashed sync worker, or
 * two machines replaying the same OmniRoute event - produces the SAME key, so
 * the second delivery is recognised as already-applied instead of creating a
 * second memory. It is persisted, so the encoding below is frozen for the life
 * of `CENTRAL_CONTENT_VERSION`.
 */
export function idempotencyKey(identity: SemanticIdentity): string {
  const fields: readonly string[] = [
    identity.tenantId,
    identity.scope,
    identity.projectId,
    identity.sessionId,
    identity.memoryType,
    identity.memoryKey,
    identity.normalizedContent,
  ];
  return sha256Hex(fields.map(lengthPrefixed).join("|"));
}

/* ========================================================================== */
/* Redaction                                                                    */
/* ========================================================================== */

export interface RedactionResult {
  /** The input with every detected secret replaced by `<redacted>`. */
  content: string;
  /** `normalizedContent` of `content`. This - not `content` - is what gets hashed. */
  normalizedContent: string;
  /** Names of the rules that fired, deduplicated, in this module's declared order. */
  redactions: readonly string[];
}

interface RedactionRule {
  readonly name: string;
  readonly pattern: RegExp;
  /** Only value-shaped secrets are content; key-shaped rules may hit any key. */
  readonly predicate?: (match: string) => boolean;
  /**
   * What to write in place of the match. Defaults to the whole match becoming
   * `<redacted>`. Rules that carry a NON-SECRET part override this so the part
   * survives - see the `secret_key_value` and `bearer_token` rules: the KEY NAME
   * and the AUTH SCHEME are not secrets, and dropping them turns a diagnosable
   * row into an unreadable one.
   */
  readonly replacer?: (match: string) => string;
}

/**
 * A value, i.e. everything after the `:` / `=`: a quoted string or a run of
 * non-space characters, and when it starts with an auth SCHEME the scheme is
 * part of the value so `authorization: Bearer abc` redacts `abc` too.
 *
 * Mirrors the `SECRET_VALUE` shape in `../core/telemetry.ts` so the two agree on
 * where a value ends. It is duplicated as a literal rather than imported
 * because `telemetry.ts` does not export it, and the alternative - exporting it
 * - would edit a module this work is forbidden to restructure.
 */
const SECRET_VALUE = `(?:(?:Bearer|Basic|Token|Digest)\\s+)?(?:"[^"]*"|'[^']*'|[^\\s,;]+)`;

/**
 * `key: value` / `key=value`, keeping the key visible.
 *
 * Built from the SAME exported `SECRET_KEYS` list that `telemetry.ts` uses, so
 * adding a key there extends this rule too. Reusing the list rather than
 * retyping it is the point: a second hand-written key list is exactly the kind
 * of drift that lets a secret through in one path and not the other.
 */
const SECRET_KEY_PATTERN = new RegExp(
  `\\b(${SECRET_KEYS.map((k) => k.replace(/[_-]/g, "[_-]?")).join("|")})\\b\\s*[:=]\\s*${SECRET_VALUE}`,
  "gi",
);

/**
 * The rule set. Order is the reporting order and is stable, so `redactions` is
 * deterministic for a given input.
 *
 * Each rule is deliberately narrow enough that a false positive corrupts
 * ordinary prose rather than being tuned away: the JWT rule is the cautionary
 * example. A three-segment dot pattern alone matches `1.2.3`, `v10.20.30` and
 * `session.tool.success`, and redacting a version number is silent data loss.
 * So the shape is matched and then CONFIRMED via the existing `looksLikeJwt`,
 * which decodes the header and requires a JSON object carrying `alg`.
 */
/**
 * Keeps the key name and the auth scheme; redacts only the value.
 *
 * `password=hunter2` becomes `password=<redacted>`, NOT `<redacted>`. The key is
 * not a secret, and a centrally stored row whose credential KEY was deleted
 * along with its value is a row nobody can diagnose. `telemetry.ts`
 * `redactCredentials` does the same for the local tables; if the two disagreed
 * about this, the same artifact would look differently on the two sides.
 */
function keepKeyValue(match: string): string {
  const separator = match.search(/[:=]/);
  const key = match.slice(0, separator);
  return `${key}=${REDACTED}`;
}

/** Keeps the `Bearer` scheme, drops the token - same reasoning as `keepKeyValue`. */
function keepScheme(match: string): string {
  const separator = match.search(/\s/);
  return `${match.slice(0, separator)} ${REDACTED}`;
}

const REDACTION_RULES: readonly RedactionRule[] = Object.freeze([
  { name: "secret_key_value", pattern: SECRET_KEY_PATTERN, replacer: keepKeyValue },
  { name: "pem_private_key", pattern: /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { name: "bearer_token", pattern: /\b(bearer)\s+([A-Za-z0-9\-._~+/]{10,}={0,2})/gi, replacer: keepScheme },
  { name: "aws_access_key", pattern: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16}\b/g },
  { name: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "openai_style_key", pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  {
    name: "jwt",
    pattern: /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    predicate: (match) => looksLikeJwt(match),
  },
]);

/**
 * Redact every recognised secret, reporting WHICH rules fired.
 *
 * Required before any central write and before any raw artifact is persisted
 * (TASK Phase 3, Phase 9, Phase 16). Central storage outlives the process that
 * produced it and is replicated; a secret written once is written forever, so
 * redaction cannot be deferred to a "sanitize on read" pass that might be
 * skipped by one caller.
 *
 * Never throws. Redaction failing open would leak, so it fails closed by
 * returning the input with whatever fired removed - and a caller that cannot
 * accept a partial redaction is expected to check `redactions.length`.
 *
 * The return shape deliberately includes BOTH the redacted text and its
 * normalized form, because the caller needs the exact bytes that were hashed;
 * re-normalizing after the fact risks hashing something other than what was
 * stored.
 */
export function redactContent(raw: string): RedactionResult {
  let content = raw;
  const fired: string[] = [];
  for (const rule of REDACTION_RULES) {
    // A global RegExp carries `lastIndex` between uses, so a fresh instance is
    // required per call. Sharing one would redact only every other match.
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
    let hit = false;
    content = content.replace(pattern, (match) => {
      if (rule.predicate && !rule.predicate(match)) return match;
      hit = true;
      return rule.replacer ? rule.replacer(match) : REDACTED;
    });
    if (hit) fired.push(rule.name);
  }
  return Object.freeze({
    content,
    normalizedContent: collapse(content.normalize("NFC")),
    redactions: Object.freeze(fired),
  });
}

/**
 * The rule names this module can report. Exported so a test can enumerate the
 * full set instead of sampling it, and so a caller can document which redaction
 * classes a deployment may observe.
 */
export const REDACTION_RULE_NAMES: readonly string[] = Object.freeze(
  REDACTION_RULES.map((rule) => rule.name),
);
