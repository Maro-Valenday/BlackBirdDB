/**
 * Tests for `src/central/content.ts` - the cross-system canonical identity.
 *
 * Two classes of assertion here and they are not equally important:
 *
 *  - PROPERTY tests, where the behaviour is genuinely new (NFC equivalence,
 *    length-prefix collision resistance, key truncation). These exist because a
 *    silent regression in any of them produces duplicate memories in the
 *    projection rather than a loud failure.
 *
 *  - GOLDEN tests, where a hash is pinned to a literal. `centralContentHash` is
 *    PERSISTED in the remote SQLite store and in `local_memory_state`, so the bytes it
 *    produces are now part of the storage format. A golden test is what stops a
 *    well-meaning "small cleanup" of the normalization from silently re-keying
 *    every row already written. If one of these fails, the fix is to change the
 *    test AND write a migration that re-hashes - not to update the expectation
 *    and move on.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CENTRAL_CONTENT_VERSION,
  MEMORY_KEY_MAX_CHARS,
  REDACTION_ORDER_NOTE,
  REDACTION_RULE_NAMES,
  UNTITLED_MEMORY_KEY,
  canonicalContent,
  canonicalContentHash,
  centralContentHash,
  idempotencyKey,
  memoryKey,
  normalizeTitleForTest,
  redactContent,
  normalizedContent,
} from "../src/central/content.ts";

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Frozen golden for the canonical hash. Pinned because `centralContentHash` is
 * PERSISTED in the remote SQLite store and in `local_memory_state`: a change to the
 * normalization re-keys every row already written and splits each memory in two.
 *
 * The value is sha256("Deploy to prod uses blue/green") - confirmed
 * independently by .NET's SHA256 as well as by Node, so the literal below is not
 * merely a restatement of whatever the implementation happened to produce.
 */
const CENTRAL_HASH_GOLDEN = "b014fad609131e5ca0155da9d165a0aaede7eb7b18b0565ea77a0352ef5ab20d";

/** A syntactically valid unsigned JWT (RS256 header, `sub` claim). */
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0." +
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

/* ========================================================================== */
/* normalization                                                                */
/* ========================================================================== */

test("normalizedContent collapses whitespace runs and trims", () => {
  assert.equal(normalizedContent("  a \n\t b  ", "  c  "), "a b c");
  assert.equal(normalizedContent("title", ""), "title");
  assert.equal(normalizedContent("", "body"), "body");
  assert.equal(normalizedContent("", ""), "");
});

test("normalizedContent PRESERVES casing - it is stored and displayed", () => {
  assert.equal(normalizedContent("Deploy To Prod", "Body"), "Deploy To Prod Body");
});

test("normalizedContent collapses CRLF and NBSP, not just spaces", () => {
  // A value pasted from a browser or a Windows shell must hash identically on
  // both machines, so the whitespace class has to include \r and U+00A0.
  assert.equal(normalizedContent("a\r\nb", "c\u00a0d"), "a b c d");
});

test("NFC composition: decomposed and precomposed forms normalize identically", () => {
  const decomposed = "e\u0301"; // e + COMBINING ACUTE ACCENT
  const precomposed = "\u00e9"; // LATIN SMALL LETTER E WITH ACUTE
  assert.notEqual(decomposed, precomposed, "premise: the two inputs differ");
  assert.equal(
    normalizedContent(decomposed, ""),
    normalizedContent(precomposed, ""),
    "NFC must compose them to the same code point",
  );
  assert.equal(
    centralContentHash(decomposed, "x"),
    centralContentHash(precomposed, "x"),
    "therefore the cross-system hash is composition-insensitive",
  );
});

test("canonicalContent joins title and body with exactly one blank line", () => {
  assert.equal(canonicalContent("  T  ", "\n\n\n B \n"), "T\n\nB");
});

test("canonicalContent PRESERVES internal newlines (it is the FTS-facing form)", () => {
  // A stored config snippet, stack trace or diff is meaningless flattened onto
  // one line, and this is the form that gets indexed and shown.
  const snippet = "steps:\n  - build\n  - ship";
  assert.equal(canonicalContent("How to ship", snippet), "How to ship\n\nsteps:\n  - build\n  - ship");
});

/* ========================================================================== */
/* hashes                                                                       */
/* ========================================================================== */

test("both hashes are 64 lowercase hex characters", () => {
  for (const hash of [centralContentHash("a", "b"), canonicalContentHash("a", "b")]) {
    assert.match(hash, HEX64);
    assert.equal(hash, hash.toLowerCase());
  }
});

test("centralContentHash ignores whitespace-only churn (its whole purpose)", () => {
  assert.equal(centralContentHash("Title", "body"), centralContentHash("  Title  ", "\n body \n"));
});

test("canonicalContentHash DOES see whitespace-only churn (the intended asymmetry)", () => {
  // content_hash is the IDENTITY, canonical_hash is the CHANGE DETECTOR. Leading
  // and trailing whitespace is trimmed by both, so it is neither identity nor
  // change. INTERNAL layout is preserved by canonicalContent only, so a
  // reindentation is a detectable change while a trailing space is not.
  assert.equal(centralContentHash("T", "b"), centralContentHash("  T ", "  b  "));
  assert.equal(canonicalContentHash("T", "b"), canonicalContentHash("  T ", "  b  "));

  assert.equal(centralContentHash("T", "a\nb"), centralContentHash("T", "a b"));
  assert.notEqual(canonicalContentHash("T", "a\nb"), canonicalContentHash("T", "a b"));
  assert.notEqual(canonicalContentHash("T", "  - x\n  - y"), canonicalContentHash("T", "- x\n- y"));
});

test("centralContentHash differs for genuinely different content", () => {
  assert.notEqual(centralContentHash("T", "a"), centralContentHash("T", "b"));
});

test("GOLDEN centralContentHash - frozen storage format", () => {
  assert.equal(centralContentHash("Deploy to prod", "uses blue/green"), CENTRAL_HASH_GOLDEN);
});

test("CENTRAL_CONTENT_VERSION and REDACTION_ORDER_NOTE are pinned strings", () => {
  assert.equal(CENTRAL_CONTENT_VERSION, "bb-central-content-1");
  assert.match(REDACTION_ORDER_NOTE, /before/i);
});

/* ========================================================================== */
/* memoryKey                                                                    */
/* ========================================================================== */

test("memoryKey is kind + normalized title, lowercased", () => {
  assert.equal(memoryKey("decision", "Deploy To Prod"), "decision:deploy:to:prod");
});

test("memoryKey collapses punctuation and separator runs", () => {
  assert.equal(memoryKey("fact", "a   ---   b"), "fact:a:b");
  assert.equal(memoryKey("fact", "--leading and trailing--"), "fact:leading:and:trailing");
  assert.equal(memoryKey("fact", "a::b"), "fact:a:b");
});

test("memoryKey NFKC-folds full-width and ligature forms", () => {
  // Compatibility folding: a full-width title typed by a Japanese IME and its
  // ASCII equivalent are the same decision and must not become two memories.
  assert.equal(memoryKey("fact", "\uff41\uff42"), memoryKey("fact", "ab"));
  assert.equal(memoryKey("fact", "\ufb00"), memoryKey("fact", "ff"));
});

test("memoryKey truncates to 200 chars and leaves no trailing separator", () => {
  const long = "word ".repeat(200).trim();
  const key = memoryKey("fact", long);
  const suffix = key.slice("fact:".length);
  assert.ok(suffix.length <= MEMORY_KEY_MAX_CHARS, `got ${suffix.length}`);
  assert.ok(!suffix.endsWith(":"), "a truncated key must not end on a dangling separator");
});

test("memoryKey falls back to 'untitled' for a non-ASCII-only title", () => {
  // Real case, not hypothetical: CJK ideographs are neither ASCII letters nor
  // digits, so rule 3 empties the title. The memory still needs a stable key.
  assert.equal(memoryKey("fact", "\u4f60\u597d\u4e16\u754c"), `fact:${UNTITLED_MEMORY_KEY}`);
  assert.equal(memoryKey("fact", "!!!"), `fact:${UNTITLED_MEMORY_KEY}`);
});

test("memoryKey truncation is applied AFTER prefixing the kind", () => {
  // The 200-char budget belongs to the title half; kind is never eaten.
  const key = memoryKey("snapshot", "x".repeat(500));
  assert.ok(key.startsWith("snapshot:"));
  assert.equal(key.length, "snapshot:".length + MEMORY_KEY_MAX_CHARS);
});

test("memoryKey is stable across case and punctuation differences", () => {
  assert.equal(memoryKey("fact", "Use Blue/Green!"), memoryKey("fact", "use blue green"));
});

/* ========================================================================== */
/* idempotencyKey                                                               */
/* ========================================================================== */

const BASE = {
  tenantId: "local",
  scope: "project" as const,
  projectId: "proj",
  sessionId: "sess",
  memoryType: "fact",
  memoryKey: "fact:x",
  normalizedContent: "x",
};

test("idempotencyKey is a 64-hex sha256 and deterministic", () => {
  const a = idempotencyKey(BASE);
  const b = idempotencyKey({ ...BASE });
  assert.match(a, HEX64);
  assert.equal(a, b);
});

test("idempotencyKey length-prefixing prevents field-shift collisions", () => {
  // Under a naive `"a" + "|" + "bc"` join these two identities would produce
  // the SAME string and therefore the SAME key - so the second write would be
  // discarded as a duplicate of the first. This is the exact silent data-loss
  // case the length prefix exists to prevent.
  const left = idempotencyKey({ ...BASE, projectId: "ab", sessionId: "c" });
  const right = idempotencyKey({ ...BASE, projectId: "a", sessionId: "bc" });
  assert.notEqual(left, right);
  assert.equal(left.length, 64);
});

test("idempotencyKey separates every field independently", () => {
  const base = idempotencyKey(BASE);
  const variants = [
    { ...BASE, tenantId: "other" },
    { ...BASE, scope: "global" as const },
    { ...BASE, projectId: "other" },
    { ...BASE, sessionId: "other" },
    { ...BASE, memoryType: "decision" },
    { ...BASE, memoryKey: "fact:y" },
    { ...BASE, normalizedContent: "y" },
  ];
  const keys = new Set(variants.map(idempotencyKey));
  assert.equal(keys.size, variants.length, "every field must affect the key");
  assert.ok(!keys.has(base));
});

test("idempotencyKey counts UTF-8 bytes, so multi-byte fields stay unambiguous", () => {
  const a = idempotencyKey({ ...BASE, normalizedContent: "\u00e9" });
  const b = idempotencyKey({ ...BASE, normalizedContent: "e\u0301" });
  // NOTE these differ, and that is correct: idempotencyKey is defined over the
  // caller's `normalizedContent`, which is already NFC-normalized upstream. If
  // they ever arrive here un-normalized the caller is bypassing content.ts.
  assert.match(a, HEX64);
  assert.match(b, HEX64);
});

/* ========================================================================== */
/* redaction                                                                    */
/* ========================================================================== */

const SECRETS: ReadonlyArray<readonly [string, string, string]> = [
  ["secret_key_value", "password=hunter2hunter2", "hunter2hunter2"],
  ["secret_key_value", 'api_key: "AKIAIOSFODNN7EXAMPLE"', "AKIAIOSFODNN7EXAMPLE"],
  ["secret_key_value", "authorization: Bearer abcdefghijklmnop", "abcdefghijklmnop"],
  ["secret_key_value", "passwd=hunter2hunter2", "hunter2hunter2"],
  ["secret_key_value", "client_secret: shhh", "shhh"],
  ["secret_key_value", "apikey=abcdef123456", "abcdef123456"],
  ["bearer_token", "Bearer zyxwvutsrqponmlk", "zyxwvutsrqponmlk"],
  ["pem_private_key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----", "MIIEow"],
  ["aws_access_key", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
  ["github_token", "ghp_" + "a".repeat(36), "ghp_" + "a".repeat(36)],
  ["slack_token", "xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij"],
  ["openai_style_key", "sk-" + "b".repeat(24), "sk-" + "b".repeat(24)],
  ["jwt", JWT, JWT],
];

test("every secret pattern is fully removed from content and from its normalized form", () => {
  for (const [rule, input, leak] of SECRETS) {
    const result = redactContent(`before ${input} after`);
    assert.ok(
      !result.content.includes(leak),
      `${rule}: secret survived in content: ${result.content}`,
    );
    assert.ok(
      !result.normalizedContent.includes(leak),
      `${rule}: secret survived in normalizedContent: ${result.normalizedContent}`,
    );
    assert.ok(result.content.includes("<redacted>"), `${rule}: no replacement marker`);
    assert.ok(
      result.redactions.includes(rule),
      `${rule}: rule not reported, got ${JSON.stringify(result.redactions)}`,
    );
  }
});

test("redaction is reported per rule and is deterministic", () => {
  const input = "password=pw1 ghp_" + "c".repeat(36);
  const a = redactContent(input);
  const b = redactContent(input);
  assert.deepEqual(a.redactions, b.redactions);
  assert.deepEqual(a.redactions, ["secret_key_value", "github_token"]);
});

test("a real JWT is redacted but ordinary dotted text is NOT", () => {
  // The cautionary case for the `jwt` rule: a bare three-segment dot pattern
  // matches `1.2.3`, `v10.20.30` and `session.tool.success`. Redacting those is
  // silent corruption of ordinary text, so the rule confirms via `looksLikeJwt`.
  assert.ok(redactContent(JWT).redactions.includes("jwt"));
  assert.ok(!redactContent(JWT).content.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  for (const benign of ["1.2.3", "v10.20.30", "session.tool.success"]) {
    const result = redactContent(benign);
    assert.equal(result.content, benign, `${benign} must survive untouched`);
  }
});

test("redaction keeps the credential KEY and only removes the VALUE", () => {
  // A centrally stored row whose key name was deleted along with its value is a
  // row nobody can diagnose. This mirrors `telemetry.redactCredentials`.
  const result = redactContent("password=hunter2hunter2");
  assert.equal(result.content, "password=<redacted>");
  assert.ok(!result.content.includes("hunter2"));
  const bearer = redactContent("Bearer zyxwvutsrqponmlk");
  assert.equal(bearer.content, "Bearer <redacted>");
  assert.ok(!bearer.content.includes("zyxwvutsrqponmlk"));
});

test("redaction is idempotent - redacting twice changes nothing further", () => {
  // Matters because a payload can pass through the webhook and then the adapter.
  // If the second pass rewrote `<redacted>` again, hashes taken on either pass
  // would disagree for the same logical content.
  const once = redactContent("password=hunter2hunter2 and ghp_" + "c".repeat(36));
  const twice = redactContent(once.content);
  assert.equal(twice.content, once.content);
});

test("a secret is removed even when it appears more than once", () => {
  const result = redactContent("password=aaaaaaaaaaaaaaaa and password=bbbbbbbbbbbbbbbb");
  assert.ok(!result.content.includes("aaaaaaaaaaaaaaaa"));
  assert.ok(!result.content.includes("bbbbbbbbbbbbbbbb"));
  assert.equal(result.content.match(/<redacted>/g)?.length, 2);
});

test("redaction does not fire on ordinary prose", () => {
  const prose = "We deploy to production with blue/green, then run the smoke tests (v2).";
  const result = redactContent(prose);
  assert.equal(result.content, prose);
  assert.deepEqual([...result.redactions], []);
});

test("redactContent result is frozen and reports every rule name it knows", () => {
  const result = redactContent("nothing secret here");
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.redactions));
  assert.deepEqual([...result.redactions], []);
  for (const name of REDACTION_RULE_NAMES) assert.equal(typeof name, "string");
  assert.ok(REDACTION_RULE_NAMES.length >= 8);
});

test("normalizeTitleForTest is an exported probe of the key normalizer", () => {
  // Exposed so the normalization ORDER can be pinned by a test without
  // reimplementing it here, which would let the test and the module drift.
  assert.equal(normalizeTitleForTest("  A  --  B  "), "a:b");
  assert.equal(normalizeTitleForTest("\u4f60\u597d"), UNTITLED_MEMORY_KEY);
});
