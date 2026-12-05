/**
 * P0-1 and P0-2 regression: JSON-shaped credentials must not survive redaction.
 *
 * THE DEFECT P0-1 PINS
 * --------------------
 * `redactCredentials` (src/core/telemetry.ts) recognised `api_key=<secret>` and
 * `Bearer <secret>` but returned a JSON member such as `{"api_key":"secret"}`
 * BYTE-IDENTICAL. The key/value rule needs `key` + `:` / `=`, and a `"` sits
 * between a JSON key and its colon, so the rule never fired. Telemetry stores a
 * redacted query preview permanently, so a payload pasted into a search was a
 * credential written to disk.
 *
 * THE SECOND P0 THIS FILE ALSO PINS, AND WHY IT IS NOT PINNED AS A LEAK
 * ----------------------------------------------------------------------
 * Fixing P0-1 structurally - `redactJsonCredentials` - still left two measured
 * leaks, because it engaged only when the WHOLE string parsed as JSON, and a
 * query is a sentence rather than a payload:
 *   1. a JSON FRAGMENT embedded in ordinary text - `see {"api_key":"secret"} for
 *      details`;
 *   2. MALFORMED / truncated JSON - `{"api_key":"secret",`.
 * Both came back byte-identical, canary and all, and both reached the stored
 * `query_preview`. They are asserted here as FIXED behaviour.
 *
 * A tripwire is legitimate exactly once, as a deliberate marker of a known
 * defect, so the earlier draft of this file's `MALFORMED` table was NOT left
 * pinning these two as "expected". Such a pin fires red on the day someone fixes
 * the leak and green today, which is a second tripwire pointing the wrong way:
 * it rewards the defect and punishes the repair. Every case below now asserts
 * what must happen, and the exact-output assertions are what make a partial fix
 * - the right bytes in the wrong place - fail.
 *
 * EVERY VALUE BELOW IS A SYNTHETIC CANARY
 * ---------------------------------------
 * `CANARY_ZZTOP` is not a credential, is not plausible as one, and exists only so
 * a leak is greppable. No real or plausible credential appears in this file, in
 * any fixture it writes, or in the evidence file. (TASK.md: "Никаких credential
 * values в logs/evidence".)
 *
 * THE TWO DIRECTIONS ARE BOTH ASSERTED
 * ------------------------------------
 * A redactor's failure mode is not only "it missed a secret" - it is also "it
 * redacts everything", which looks green and destroys the feature. So every
 * ordinary-payload case below asserts byte equality, and the negative-control
 * block does the same for prose. The JSON path is structural: it re-serialises a
 * region it actually changed, which is exactly the kind of change that could
 * silently reformat an operator's request, so those equality assertions are load
 * bearing rather than decorative. `tests/telemetry.test.ts` pins the same
 * contract for 13 strings of ordinary prose and must stay green.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withFreshDir } from "./support/portable.ts";
import {
  REDACTED,
  PATTERN_SOURCES,
  redactCredentials,
  redactJsonCredentials,
  sanitizeQueryForTelemetry,
} from "../src/core/telemetry.ts";

/** Synthetic, obviously-not-a-credential marker. */
const CANARY = "CANARY_ZZTOP";

/* -------------------------------------------------------------------------- */
/* the ten required cases, each with what must happen                          */
/* -------------------------------------------------------------------------- */

/**
 * `expect` is asserted for exact equality, so a fix that redacts the value but
 * corrupts the payload around it fails here rather than passing on a substring
 * check.
 */
interface RedactionCase {
  label: string;
  input: string;
  /** The output must be exactly this. */
  expect: string;
}

const SECRET_CASES: RedactionCase[] = [
  // 1. the reported form
  {
    label: '1. flat JSON member: {"api_key":"..."}',
    input: `{"api_key":"${CANARY}"}`,
    expect: `{"api_key":"${REDACTED}"}`,
  },
  // 2. camelCase spelling, which is NOT in SECRET_KEYS verbatim
  {
    label: '2. camelCase JSON member: {"apiKey":"..."}',
    input: `{"apiKey":"${CANARY}"}`,
    expect: `{"apiKey":"${REDACTED}"}`,
  },
  // 3. a third key
  {
    label: '3. flat JSON member: {"token":"..."}',
    input: `{"token":"${CANARY}"}`,
    expect: `{"token":"${REDACTED}"}`,
  },
  // 4. a fourth key
  {
    label: '4. flat JSON member: {"password":"..."}',
    input: `{"password":"${CANARY}"}`,
    expect: `{"password":"${REDACTED}"}`,
  },
  // 5. nesting: the secret is two levels down, under a NON-secret parent key, so
  //    neither the parent nor the parent chain is a credential name.
  {
    label: "5. nested credentials",
    input: `{"service":"demo","config":{"database":{"password":"${CANARY}"}}}`,
    expect: `{"service":"demo","config":{"database":{"password":"${REDACTED}"}}}`,
  },
  // 6. an array of credential objects
  {
    label: "6. array of credential objects",
    input: `[{"token":"${CANARY}"},{"name":"ok"},{"api_key":"${CANARY}"}]`,
    expect: `[{"token":"${REDACTED}"},{"name":"ok"},{"api_key":"${REDACTED}"}]`,
  },
  // 7. several credentials of DIFFERENT key kinds in one payload, plus a
  //    non-secret sibling that must come through untouched.
  {
    label: "7. multiple credentials in one payload",
    input: `{"note":"rotate these","api_key":"${CANARY}","password":"${CANARY}","client_secret":"${CANARY}"}`,
    expect: `{"note":"rotate these","api_key":"${REDACTED}","password":"${REDACTED}","client_secret":"${REDACTED}"}`,
  },
  // 8. already-redacted values. Two distinct requirements: the marker must not
  //    be re-processed into something else, and the key must not be re-emitted
  //    twice. The expected value pins both.
  {
    label: "8. already-redacted JSON value stays redacted, is not re-processed",
    input: `{"api_key":"${REDACTED}","token":"${REDACTED}"}`,
    expect: `{"api_key":"${REDACTED}","token":"${REDACTED}"}`,
  },
  // 9. ordinary JSON with no credential key anywhere: must be returned BYTE
  //    IDENTICAL, including the author's irregular spacing. This is what a
  //    naive `JSON.stringify(JSON.parse(x))` implementation breaks.
  {
    label: "9. ordinary JSON is untouched, spacing and all",
    input: `{ "name":  "demo",  "count":3, "nested": { "ok": true }, "list": [1, 2] }`,
    expect: `{ "name":  "demo",  "count":3, "nested": { "ok": true }, "list": [1, 2] }`,
  },
  // 10. malformed / arbitrary text: no throw, no corruption. Handled below with
  //     dedicated assertions (no exact value can be promised for arbitrary input)
  //     - and, for the two payloads that DO carry a credential, the no-leak
  //     assertion is in P0-2 tests below rather than in the "no corruption" table.
];

/* -------------------------------------------------------------------------- */
/* P0-2: the two residual leaks, now asserted as FIXED                         */
/* -------------------------------------------------------------------------- */

/**
 * Exact-output expectations for the payloads that leaked after P0-1 was fixed.
 * Measured from the patched module, not predicted: the key is kept, the value
 * goes, and the bytes OUTSIDE the container are preserved exactly - including the
 * prose that carries the container.
 */
const RESIDUAL_CASES: RedactionCase[] = [
  {
    // Residual leak #1: a well-formed payload that is not the WHOLE string.
    label: "P0-2 #1. JSON fragment embedded in ordinary text",
    input: `see {"api_key":"${CANARY}"} for details`,
    expect: `see {"api_key":"${REDACTED}"} for details`,
  },
  {
    // Residual leak #2: truncated before its closing brace.
    label: "P0-2 #2. truncated JSON object (unclosed brace, trailing comma)",
    input: `{"api_key":"${CANARY}",`,
    expect: `{"api_key":"${REDACTED}"}`,
  },
  {
    // Residual leak #2, array spelling: the array's bracket is missing, while the
    // inner object is intact.
    label: "P0-2 #2b. truncated JSON array (missing bracket)",
    input: `[{"token":"${CANARY}"}`,
    expect: `[{"token":"${REDACTED}"}]`,
  },
  {
    // Both together: nesting must still be seen inside a fragment, not only at
    // the top level of a whole-string payload.
    label: "P0-2 #3. nested credential inside an embedded fragment",
    input: `prefix {"config":{"password":"${CANARY}"}} suffix`,
    expect: `prefix {"config":{"password":"${REDACTED}"}} suffix`,
  },
  {
    // Two separate containers in one string of prose: the walk must not stop at
    // the first one, and must not merge them.
    label: "P0-2 #4. two embedded containers in one string",
    input: `two {"token":"${CANARY}"} and {"api_key":"${CANARY}"} here`,
    expect: `two {"token":"${REDACTED}"} and {"api_key":"${REDACTED}"} here`,
  },
  {
    // Deep nesting inside a fragment, under a non-secret parent chain.
    label: "P0-2 #5. array of credential objects nested inside a fragment",
    input: `nested in prose: {"outer":{"inner":[{"client_secret":"${CANARY}"}]}}`,
    expect: `nested in prose: {"outer":{"inner":[{"client_secret":"${REDACTED}"}]}}`,
  },
];

/**
 * Cases that must NOT throw, must NOT be silently emptied, and - where a
 * credential is actually present - must NOT leak.
 *
 * `mustNotContain` is asserted as a SUBSTRING, so a case can pin that the
 * credential FORM is gone (`"api_key":"CANARY"`) while a canary sitting in prose
 * with no key in front of it is required to SURVIVE. That is the only way to say
 * "only the credential went" in one assertion.
 */
const MALFORMED: Array<{
  label: string;
  input: string;
  mustContain?: string[];
  mustNotContain?: string[];
}> = [
  {
    // Was the P0-2 leak: `mustContain: ["api_key"]` alone permitted the canary to
    // survive, which is what pinned it as expected. Now the credential must go
    // while the key stays, so the row remains diagnosable.
    label: "P0-2: unterminated JSON object carrying a credential",
    input: `{"api_key":"${CANARY}"`,
    mustContain: ["api_key"],
    mustNotContain: [`"api_key":"${CANARY}"`],
  },
  {
    label: "P0-2: JSON array with a missing bracket carrying a credential",
    input: `[{"token":"${CANARY}"}`,
    mustNotContain: [`"token":"${CANARY}"`],
  },
  {
    // THE key over-redaction assertion for this file: the payload is embedded in
    // prose AND contains the canary twice - once in the prose, with no key in
    // front of it, and once as the credential value. The credential form must
    // vanish; the keyless prose canary must NOT. A redactor that blanks the whole
    // string, or one that treats a keyless canary as a credential, fails here.
    label: "P0-2: a query that merely CONTAINS a fragment - only the credential goes",
    input: `the request was ${CANARY}-free {"api_key":"${CANARY}"} ok`,
    mustContain: ["the request was", `${CANARY}-free`],
    mustNotContain: [`"api_key":"${CANARY}"`],
  },
  {
    // A truncated payload whose container is malformed by a MISMATCHED closer.
    // The credential is deep inside and must not be lost just because the
    // structure cannot be read exactly.
    label: "P0-2: malformed container (mismatched closer) with a credential inside",
    input: `broken {"note":"a { b","token":"${CANARY}", "a":[1,2}`,
    mustContain: ["broken", "note"],
    mustNotContain: [`"token":"${CANARY}"`],
  },
  { label: "JSON with a trailing comma and no credential", input: `{"a":1,}`, mustContain: ["a"] },
  { label: "bare object literal, no keys", input: `{}`, mustContain: ["{", "}"] },
  { label: "empty array", input: `[]`, mustContain: ["[", "]"] },
  { label: "lone brace", input: `{` },
  { label: "lone bracket", input: `[` },
  { label: "JSON5-ish comments inside JSON", input: `{ /* note */ "a": 1 }` },
  {
    // A member with NO value is not valid JSON and there is no value to leak, so
    // this stays untouched by design. Asserted explicitly so the next reader does
    // not read it as a surviving leak: the KEY is visible, the credential is not
    // there at all.
    label: "member with no value at all (no credential present)",
    input: `{ "token":  }`,
    mustContain: ["token"],
  },
  {
    label: "arbitrary binary-ish text around a credential-free object",
    input: "\u0000\u0001{ \"token\":  } \u00ff",
    mustContain: ["token"],
  },
  { label: "very deep nesting", input: `${"{".repeat(200)}"a":1${"}".repeat(200)}` },
  { label: "a huge JSON array", input: JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i, name: `row-${i}` }))) },
  {
    label: "a lone canary with no key in front of it is NOT a credential",
    input: `the query mentions ${CANARY} and nothing else`,
    mustContain: [CANARY],
  },
];

/* ========================================================================== */
/* the ten cases                                                                */
/* ========================================================================== */

test("P0-1: JSON-shaped credentials are redacted structurally, key kept and value gone", () => {
  for (const c of SECRET_CASES) {
    const out = redactCredentials(c.input);
    assert.ok(
      !out.includes(CANARY),
      `LEAK in ${c.label}: the canary survived redaction -> ${JSON.stringify(out)}`,
    );
    assert.equal(out, c.expect, `${c.label}: output was ${JSON.stringify(out)}`);
  }
});

test("P0-1: every spelling of a secret key is recognised inside JSON, not just the ones in SECRET_KEYS", () => {
  // `apiKey` and `api-key` and `APIKEY` are one key, matched case- and
  // separator-insensitively. Pinned by enumeration, not sampled.
  for (const spelling of ["api_key", "apiKey", "APIKEY", "api-key", "Api-Key", "API_KEY", "apikey"]) {
    const input = `{"${spelling}":"${CANARY}"}`;
    const out = redactCredentials(input);
    assert.ok(!out.includes(CANARY), `LEAK for spelling ${spelling} -> ${JSON.stringify(out)}`);
    assert.ok(out.includes(REDACTED), `no marker for spelling ${spelling} -> ${JSON.stringify(out)}`);
  }
});

test("P0-1: a NON-string credential value is still a leak and is still redacted", () => {
  // A number, a boolean and a nested object under a secret key are all values a
  // string-shaped rule cannot see. The whole value must go.
  const cases = [
    `{"token":1234567890}`,
    `{"password":true}`,
    `{"client_secret":{"value":"${CANARY}","rotated":false}}`,
  ];
  for (const input of cases) {
    const out = redactCredentials(input);
    assert.ok(!out.includes("1234567890"), `numeric leak from ${input} -> ${out}`);
    assert.ok(!out.includes(CANARY), `canary leak from ${input} -> ${out}`);
    assert.ok(out.includes(REDACTED), `no marker for ${input} -> ${out}`);
  }
});

test("P0-1: malformed and arbitrary text does not throw and is not corrupted", () => {
  for (const c of MALFORMED) {
    let out: string | null = null;
    assert.doesNotThrow(() => {
      out = redactCredentials(c.input);
    }, `${c.label}: redactCredentials must never throw`);
    assert.equal(typeof out, "string", `${c.label}: must return a string`);
    assert.ok((out as string).length > 0, `${c.label}: must not be emptied`);
    for (const needle of c.mustContain ?? []) {
      assert.ok(
        (out as string).includes(needle),
        `${c.label}: ${JSON.stringify(needle)} was lost -> ${JSON.stringify(out)}`,
      );
    }
    for (const needle of c.mustNotContain ?? []) {
      assert.ok(
        !(out as string).includes(needle),
        `${c.label}: LEAK, ${JSON.stringify(needle)} survived -> ${JSON.stringify(out)}`,
      );
    }
  }
  // The documented total-function contract on the two degenerate inputs.
  assert.equal(redactCredentials(""), "");
  assert.equal(redactCredentials("   "), "   ");
});

test("P0-1: redaction is IDEMPOTENT - redacting twice changes nothing the second time", () => {
  // Non-idempotence is how "already redacted" becomes "double processed":
  // a second pass over a redacted payload must be a fixed point.
  const inputs = [
    `{"api_key":"${CANARY}"}`,
    `{"config":{"password":"${CANARY}"}}`,
    `[{"token":"${CANARY}"}]`,
    `api_key=${CANARY}`,
    `Bearer ${CANARY}0123456789`,
    `{"note":"rotate these","api_key":"${CANARY}","password":"${CANARY}"}`,
    // The P0-2 shapes: a redacted FRAGMENT has to be a fixed point too, or a
    // second pass over a stored preview would keep rewriting it.
    `see {"api_key":"${CANARY}"} for details`,
    `{"api_key":"${CANARY}",`,
    `[{"token":"${CANARY}"}`,
    `prefix {"config":{"password":"${CANARY}"}} suffix`,
  ];
  for (const input of inputs) {
    const once = redactCredentials(input);
    const twice = redactCredentials(once);
    assert.equal(twice, once, `NOT IDEMPOTENT for ${JSON.stringify(input)}: once=${JSON.stringify(once)} twice=${JSON.stringify(twice)}`);
    assert.ok(!once.includes(`"api_key":"${CANARY}"`), `LEAK on the first pass: ${JSON.stringify(once)}`);
    assert.ok(!once.includes(`"token":"${CANARY}"`), `LEAK on the first pass: ${JSON.stringify(once)}`);
    assert.ok(!once.includes(`"password":"${CANARY}"`), `LEAK on the first pass: ${JSON.stringify(once)}`);
  }
});

test("P0-1: the stored telemetry preview carries no JSON credential, while the row stays diagnosable", async () => {
  // The real-world consequence: what sanitizeQueryForTelemetry hands to the
  // database row. Fixtures live under tests/support/portable.ts, never under a
  // hard-coded drive letter.
  await withFreshDir("p0-1-redaction", (dir) => {
    const payload = `{"api_key":"${CANARY}","note":"rotate the demo key"}`;
    const fixturePath = join(dir, "query.txt");
    writeFileSync(fixturePath, payload, "utf8");
    const readBack = readFileSync(fixturePath, "utf8");

    const out = sanitizeQueryForTelemetry(readBack);
    assert.ok(!out.preview.includes(CANARY), `LEAK into query_preview: ${out.preview}`);
    assert.ok(out.preview.includes(REDACTED), `no marker in the preview: ${out.preview}`);
    assert.ok(out.preview.includes("api_key"), "the KEY must survive so the row stays diagnosable");
    assert.match(out.hash, /^[0-9a-f]{64}$/, "the hash must still be a sha256 hex digest");
    // The hash is of the RAW query, so a fix to redaction must not move it -
    // that is what keeps existing rows comparable.
    assert.equal(
      out.hash,
      sanitizeQueryForTelemetry(payload).hash,
      "the query_hash must be computed from the RAW query, so redaction does not change identity",
    );
  });
});

/* ========================================================================== */
/* P0-2: the two residual leaks, asserted as fixed                             */
/* ========================================================================== */

test("P0-2: a JSON FRAGMENT embedded in ordinary text is redacted, not left to the text path", () => {
  // This whole group leaked byte-identically while the whole-string case was
  // already fixed, because the JSON path required the ENTIRE string to parse.
  for (const c of RESIDUAL_CASES.filter((x) => x.label.includes("#1") || x.label.includes("#3") || x.label.includes("#4") || x.label.includes("#5"))) {
    const out = redactCredentials(c.input);
    assert.ok(
      !out.includes(CANARY),
      `P0-2 LEAK (embedded fragment) in ${c.label}: the canary survived redaction -> ${JSON.stringify(out)}`,
    );
    assert.ok(
      out.includes(REDACTED),
      `P0-2 NO MARKER in ${c.label}: nothing was redacted -> ${JSON.stringify(out)}`,
    );
    assert.equal(
      out,
      c.expect,
      `P0-2 WRONG BYTES in ${c.label}: the container was rewritten but the text around it was not preserved -> ${JSON.stringify(out)}`,
    );
  }
});

test("P0-2: MALFORMED / truncated JSON is redacted, not returned unchanged", () => {
  // A payload truncated in transit, by a log line, or by a copy-paste is the
  // shape that leaked second. A repair makes it parseable; the walk then sees
  // the key by construction, exactly as it does for a whole-string payload.
  for (const c of RESIDUAL_CASES.filter((x) => x.label.includes("#2"))) {
    const out = redactCredentials(c.input);
    assert.ok(
      !out.includes(CANARY),
      `P0-2 LEAK (malformed JSON) in ${c.label}: the canary survived redaction -> ${JSON.stringify(out)}`,
    );
    assert.ok(
      out.includes(REDACTED),
      `P0-2 NO MARKER in ${c.label}: nothing was redacted -> ${JSON.stringify(out)}`,
    );
    assert.equal(
      out,
      c.expect,
      `P0-2 WRONG BYTES in ${c.label}: a repaired payload must come back canonically closed and redacted -> ${JSON.stringify(out)}`,
    );
  }
});

test("P0-2: neither residual leak reaches the STORED query_preview", async () => {
  // The same two payloads as above, measured where they actually matter: the
  // string that is written to the search_telemetry row. `assert.ok(!...)` on the
  // preview alone is the acceptance criterion; the marker assertions keep it from
  // passing by emptying the preview.
  await withFreshDir("p0-2-preview", (dir) => {
    const queries = [
      `see {"api_key":"${CANARY}"} for details`,
      `{"api_key":"${CANARY}",`,
      `[{"token":"${CANARY}"}`,
      `prefix {"config":{"password":"${CANARY}"}} suffix`,
    ];
    for (const query of queries) {
      const fixturePath = join(dir, "query.txt");
      writeFileSync(fixturePath, query, "utf8");
      const readBack = readFileSync(fixturePath, "utf8");
      const out = sanitizeQueryForTelemetry(readBack);
      assert.ok(
        !out.preview.includes(`"api_key":"${CANARY}"`) &&
          !out.preview.includes(`"token":"${CANARY}"`) &&
          !out.preview.includes(`"password":"${CANARY}"`),
        `P0-2 LEAK INTO query_preview for ${JSON.stringify(query)} -> ${JSON.stringify(out.preview)}`,
      );
      assert.ok(
        out.preview.includes(REDACTED),
        `P0-2 NO MARKER in query_preview for ${JSON.stringify(query)} -> ${JSON.stringify(out.preview)}`,
      );
      assert.match(out.hash, /^[0-9a-f]{64}$/, "the hash must still be a sha256 hex digest");
    }
  });
});

/* ========================================================================== */
/* NEGATIVE CONTROLS - no false positives                                      */
/* ========================================================================== */

test("NEGATIVE CONTROL: ordinary prose and ordinary payloads are returned byte for byte", () => {
  const innocent: string[] = [
    "the password reset flow sends an email",
    "token bucket rate limiter notes",
    "the bearer walked through the gate",
    "api-key rotation policy for this service",
    "secret santa gift exchange plan",
    "private key escrow procedure is documented",
    "authorization header parsing rules",
    "client_secret rotation is quarterly",
    "sqltextliteral renders quotes",
    "1.2.3",
    "v10.20.30",
    // Ordinary JSON: no secret key, so nothing may change - not even whitespace.
    `{"name":"demo","count":3,"ok":true}`,
    `{ "spaced":  "out",   "list": [1,2,3] }`,
    `["a","b","c"]`,
    `{"keys":{"password_reset":{"enabled":true}}}`,
    // Prose that CONTAINS JSON punctuation, which a naive separator-gap patch
    // would mangle.
    'the log line was "api_key" : missing from the request',
    "config: the note field is where the api_key rotation status goes",
  ];
  for (const text of innocent) {
    const out = redactCredentials(text);
    assert.equal(
      out,
      text,
      `OVER-REDACTION: ${JSON.stringify(text)} was rewritten to ${JSON.stringify(out)}`,
    );
  }
});

test("NEGATIVE CONTROL: text that merely LOOKS like JSON is returned byte for byte", () => {
  // The other half of the P0-2 fix: the path now scans for containers ANYWHERE in
  // the string, so prose containing a brace or a bracket is the new false-positive
  // risk. Each of these must come back byte-identical - the scanner is allowed to
  // guess that a container starts, but it may only EDIT a region that really
  // parses and really contains a credential key.
  const lookalikes: Array<[string, string]> = [
    ["an unmatched brace in prose", "brace { alone and } brace"],
    ["an escaped brace in prose", 'he said "the value is {" to escape'],
    ["a markdown link", "markdown [link](http://example.invalid/x) here"],
    ["brackets used as prose punctuation", "prose with ] and [ brackets ] mixed ["],
    ["an unterminated array of plain numbers", "array [1, 2,"],
    ["an unterminated array of plain objects", `[ {"a": 1},`],
    ["a truncated object with no credential", `{"a": [1, 2}`],
    ["braces around a code block", `c code: if (x) { return {"a":1}; } // tail`],
    ["a JSON5 comment", `{ /* note */ "a": 1 }`],
    ["an empty object", `{}`],
    ["an empty array", `[]`],
    ["a lone brace", "{"],
    ["a lone bracket", "["],
  ];
  for (const [label, text] of lookalikes) {
    const out = redactCredentials(text);
    assert.equal(
      out,
      text,
      `OVER-REDACTION (${label}): ${JSON.stringify(text)} was rewritten to ${JSON.stringify(out)}`,
    );
    assert.ok(
      !out.includes(REDACTED),
      `OVER-REDACTION (${label}): a redaction marker appeared in ${JSON.stringify(text)} -> ${JSON.stringify(out)}`,
    );
  }
});

test("NEGATIVE CONTROL: a member name that merely CONTAINS a secret word is not a credential key", () => {
  // The single most likely over-redaction of this fix: substring matching on the
  // key. `tokenizer`, `tokens` and `mytoken` are ordinary data. The canary must
  // SURVIVE under all of them, and the output must be byte-identical.
  const innocent: string[] = [
    `{"tokenizer":"${CANARY}"}`,
    `{"tokens":"${CANARY}"}`,
    `{"mytoken":"${CANARY}"}`,
    `{"token_count":"${CANARY}"}`,
    `{"password_hint":"${CANARY}"}`,
    `{"secretary":"${CANARY}"}`,
    `{"api_keys_used":["${CANARY}"]}`,
    `{"bearer_plant":"${CANARY}"}`,
  ];
  for (const text of innocent) {
    const out = redactCredentials(text);
    assert.equal(
      out,
      text,
      `OVER-REDACTION: ${JSON.stringify(text)} was rewritten to ${JSON.stringify(out)}`,
    );
    assert.ok(
      out.includes(CANARY),
      `the canary was eaten from an innocent payload ${JSON.stringify(text)} -> ${JSON.stringify(out)}`,
    );
  }
});

test("NEGATIVE CONTROL: the pre-existing text forms still redact, so the JSON path is not a REPLACEMENT", () => {
  // Positive control for the OTHER half of the scanner. Without these the JSON
  // path could pass its own suite while the shipped kv/Bearer behaviour silently
  // regressed.
  const cases: Array<[string, string]> = [
    [`api_key=${CANARY}`, `api_key=${REDACTED}`],
    [`api_key: ${CANARY}`, `api_key=${REDACTED}`],
    [`password=${CANARY}`, `password=${REDACTED}`],
    [`token=${CANARY}`, `token=${REDACTED}`],
    [`Bearer ${CANARY}0123456789`, `Bearer ${REDACTED}`],
    [`authorization: Basic ${CANARY}0123`, `authorization=${REDACTED}`],
  ];
  for (const [input, expect] of cases) {
    const out = redactCredentials(input);
    assert.equal(out, expect, `text-path regression for ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
    assert.ok(!out.includes(CANARY), `LEAK from ${JSON.stringify(input)}`);
  }
});

test("NEGATIVE CONTROL: a canary is actually REDACTED somewhere, so the checks above are not vacuous", () => {
  // The whole file is built on `!out.includes(CANARY)`. If `CANARY` were somehow
  // never produced by any input, every leak assertion would pass for the wrong
  // reason. Prove the marker is produced by the same scanner, from the same
  // canary, in at least one input of each shape.
  const probes: Array<[string, boolean]> = [
    [`{"api_key":"${CANARY}"}`, true],
    [`api_key=${CANARY}`, true],
    [`Bearer ${CANARY}0123456789`, true],
    // The two P0-2 shapes, so the new assertions cannot pass vacuously either.
    [`see {"api_key":"${CANARY}"} for details`, true],
    [`{"api_key":"${CANARY}",`, true],
    [`the query mentions ${CANARY} with no key in front of it`, false],
    [`{"nothing":"${CANARY}"}`, false], // canary under a NON-secret key is not this rule's job
    [`{"tokenizer":"${CANARY}"}`, false], // nor is a key that merely contains one
  ];
  let produced = 0;
  for (const [input, expectRedacted] of probes) {
    const out = redactCredentials(input);
    if (expectRedacted) {
      assert.ok(
        !out.includes(CANARY),
        `probe ${JSON.stringify(input)} was NOT redacted -> ${JSON.stringify(out)}`,
      );
      produced += 1;
    } else {
      // The mirror arm: an input with no credential must come back with the
      // canary STILL PRESENT. Asserting only the redacting direction would make
      // this probe pass vacuously if the scanner emptied everything.
      assert.ok(
        out.includes(CANARY),
        `probe ${JSON.stringify(input)} lost its canary to an over-eager redactor -> ${JSON.stringify(out)}`,
      );
    }
  }
  assert.ok(produced >= 5, `the scanner only redacted ${produced} probes: the suite would be vacuous`);
});

/* ========================================================================== */
/* DEFECT-B: four JSON-MEMBER BYPASS SHAPES                                     */
/* ========================================================================== */

/**
 * DEFECT-B, AND WHY THE EARLIER ASSESSMENT WAS NOT WRONG BUT WAS TOO NARROW
 * -------------------------------------------------------------------------
 * The P0-1 / P0-2 blocks above are built on ONE shape of JSON member: a
 * well-formed `"key":"value"` pair, quoted on both sides, inside something that
 * either parses whole or can be repaired until it does. A later security pass
 * enumerated the shapes that assumption left behind, and found FOUR that came
 * back from `redactCredentials` BYTE-IDENTICAL, canary and all:
 *
 *   A1  api_key":"S          no opening brace anywhere, so the container scan
 *                           never engaged at all.
 *   A2  api_key":"S}         as A1, plus a trailing brace.
 *   A8  "api_key":"S         opening quote present, closing brace missing.
 *   A5  {"api_key":"S\"} tail
 *                           an UNTERMINATED string literal. The region walk only
 *                           rewrites a region that really parses, so this one was
 *                           never rewritten and never fell through to anything.
 *
 * The text rule could not catch them either: `KEY_VALUE_PATTERN` requires
 * `\s*[:=]` immediately after the key, and a `"` sits in that gap in all four.
 *
 * This block is NOT a replacement for the blocks above - they still pin the
 * structural path's exact behaviour. It pins the narrow textual FALLBACK that
 * closes these four, and it pins the false-positive boundary around it.
 */
const BYPASS_SHAPES: RedactionCase[] = [
  {
    label: "A1. member with no opening brace anywhere in the string",
    input: `api_key":"${CANARY}`,
    expect: `api_key":"${REDACTED}"`,
  },
  {
    label: "A2. as A1, plus a trailing brace",
    input: `api_key":"${CANARY}}`,
    expect: `api_key":"${REDACTED}"`,
  },
  {
    label: "A8. opening quote present, closing brace missing",
    input: `"api_key":"${CANARY}`,
    expect: `"api_key":"${REDACTED}"`,
  },
  {
    // A5's expectation is the DOCUMENTED TRADE-OFF, asserted rather than
    // avoided: the literal is unterminated, so `} tail` is genuinely ambiguous
    // and is consumed as part of the value. The alternative - decline to redact
    // - would mean storing the canary. The canary being gone is the point; the
    // lost brace is the accepted cost.
    label: "A5. escaped quote, unterminated literal, trailing text",
    input: `{"api_key":"${CANARY}\\"} tail`,
    expect: `{"api_key":"${REDACTED}"`,
  },
];

/**
 * POSITIVE CONTROL, run once per group.
 *
 * Every leak assertion in this block is `!out.includes(CANARY)`. An assertion of
 * that shape passes for two very different reasons: the scanner worked, or the
 * scanner ate the entire string. This helper removes the second reason by
 * requiring that the input genuinely carried the canary AND that the output
 * genuinely kept non-secret text, so "canary absent" can only mean "the canary
 * was removed" and never "the output was emptied".
 */
function assertKilled(label: string, input: string, out: string, expect: string): void {
  assert.ok(
    input.includes(CANARY),
    `VACUOUS ${label}: the input never contained the canary, so a leak assertion on it proves nothing -> ${JSON.stringify(input)}`,
  );
  assert.ok(
    out.length > 0,
    `OVER-REDACTION ${label}: the output was emptied, which satisfies a leak assertion for the wrong reason`,
  );
  assert.ok(
    !out.includes(CANARY),
    `DEFECT-B LEAK in ${label}: the canary survived redaction -> ${JSON.stringify(out)}`,
  );
  assert.equal(out, expect, `WRONG BYTES in ${label}: expected ${JSON.stringify(expect)} -> ${JSON.stringify(out)}`);
}

test("DEFECT-B: all four measured JSON-member bypass shapes are killed", () => {
  for (const c of BYPASS_SHAPES) {
    assertKilled(c.label, c.input, redactCredentials(c.input), c.expect);
  }
  // The counter-arm of the positive control: the same canary under a key that is
  // NOT in the contract must SURVIVE. If it did not, the four assertions above
  // would be passing because the matcher eats everything, not because it is right.
  const inert = redactCredentials(`api_key":"${CANARY}` .replace("api_key", "nothing"));
  assert.ok(
    inert.includes(CANARY),
    `the bypass assertions are not discriminating: a NON-secret key lost its canary -> ${JSON.stringify(inert)}`,
  );
});

test("DEFECT-B: the four shapes are killed through redactJsonCredentials itself, not only via the wrapper", () => {
  // The wrapper could in principle be rescuing these via some other rule added
  // later. Pinning the function that owns the defect means the fix cannot be
  // undone by moving it somewhere else.
  for (const c of BYPASS_SHAPES) {
    const out = redactJsonCredentials(c.input);
    assertKilled(`redactJsonCredentials / ${c.label}`, c.input, out, c.expect);
  }
});

test("DEFECT-B: correct JSON still cleans exactly as before, and the fragment pass does not regress it", () => {
  // The fallback runs AFTER the structural pass, so a payload the structural path
  // handles must come back with its own semantics intact - including the members
  // the structural path deliberately does NOT recognise.
  const cases: RedactionCase[] = [
    {
      label: "direct JSON member",
      input: `{"api_key":"${CANARY}"}`,
      expect: `{"api_key":"${REDACTED}"}`,
    },
    {
      label: "nested objects, secret two levels down",
      input: `{"outer":{"inner":{"password":"${CANARY}"}}}`,
      expect: `{"outer":{"inner":{"password":"${REDACTED}"}}}`,
    },
    {
      label: "array of credential objects, non-secret sibling preserved",
      input: `[{"token":"${CANARY}"},{"name":"ok"}]`,
      expect: `[{"token":"${REDACTED}"},{"name":"ok"}]`,
    },
    {
      label: "a NON-string value is still redacted - the fragment pass only sees strings",
      input: `{"token":1234567890}`,
      expect: `{"token":"${REDACTED}"}`,
    },
  ];
  for (const c of cases) {
    const out = redactCredentials(c.input);
    assert.equal(out, c.expect, `REGRESSION in ${c.label} -> ${JSON.stringify(out)}`);
    assert.ok(!out.includes("1234567890"), `numeric leak in ${c.label} -> ${out}`);
  }
});

test("DEFECT-B: several credential pairs in ONE text, with the prose around them preserved", () => {
  // Three members in a single string, none of them inside a container. Each must
  // be caught independently, and the words between them must survive verbatim -
  // a pass that greedily swallowed to the end of the string would pass a leak
  // assertion while destroying the row.
  const input = `api_key":"${CANARY}" then token":"${CANARY}" then password":"${CANARY}" end`;
  const expect = `api_key":"${REDACTED}" then token":"${REDACTED}" then password":"${REDACTED}" end`;
  assertKilled("three members in one text", input, redactCredentials(input), expect);
});

test("DEFECT-B: prose around a closed member is preserved byte for byte", () => {
  // The safe direction of the trade-off: when the literal IS closed, the member
  // is bounded exactly and nothing outside it is touched. This is the pair to
  // A5 - together they pin both halves of the documented behaviour.
  const cases: Array<[string, string]> = [
    ["prose before and after an A8 member", `before "api_key":"${CANARY}" after`, `before "api_key":"${REDACTED}" after`],
    ["prose before and after a closed member", `before "api_key":"${CANARY}", ok`, `before "api_key":"${REDACTED}", ok`],
    ["a member followed by an ordinary key", `api_key":"${CANARY}" and "other":1`, `api_key":"${REDACTED}" and "other":1`],
  ];
  for (const [label, input, expect] of cases) {
    const out = redactCredentials(input);
    assert.equal(out, expect, `WRONG BYTES (${label}) -> ${JSON.stringify(out)}`);
    assert.ok(!out.includes(CANARY), `LEAK (${label}) -> ${JSON.stringify(out)}`);
    // The trailing prose is asserted EXPLICITLY rather than left implicit in the
    // equality, so a future change cannot quietly shorten it and still pass.
    assert.ok(
      expect.includes("after") ? out.includes("after") : true,
      `the text after the member was lost (${label}) -> ${JSON.stringify(out)}`,
    );
  }
});

test("DEFECT-B: the same trade-off on A5 is asserted explicitly - an unterminated value consumes the rest of the line", () => {
  // Stating the accepted cost as a test rather than leaving it in a comment. The
  // canary is gone, which is the security property; the trailing words are gone
  // too, which is the documented cost. Both are pinned so neither can change
  // silently.
  const input = `the request carried api_key":"${CANARY} and nothing else`;
  const out = redactCredentials(input);
  assert.ok(!out.includes(CANARY), `LEAK -> ${JSON.stringify(out)}`);
  assert.equal(
    out,
    `the request carried api_key":"${REDACTED}"`,
    `the A5 trade-off changed shape: if this now preserves the trailing prose the fallback got NARROWER, which is fine, but it must be a deliberate update to this assertion -> ${JSON.stringify(out)}`,
  );
});

test("DEFECT-B: an UNTERMINATED value is bounded by the end of ITS OWN line", () => {
  // The unterminated alternative is anchored to the END OF THE LINE (`$` under
  // the multiline flag), not to the end of the string. Without that, one member
  // on line 2 would eat lines 3 to N.
  // NOTE: this alone is not enough - the CLOSED alternative can cross a newline
  // too. See DEFECT-F1 below, which is the case that actually leaked.
  const unterminated = `first line\napi_key":"${CANARY}\nthird line`;
  const outUnterminated = redactCredentials(unterminated);
  // CORRECTED: this assertion used to expect line 3 to be SWALLOWED, which
  // contradicted this test's own stated purpose and encoded DEFECT F1. The A5
  // trade-off is bounded to the line that carries the value, so line 3 survives.
  assert.equal(
    outUnterminated,
    `first line\napi_key":"${REDACTED}"\nthird line`,
    `a line-bounded value leaked past its own newline -> ${JSON.stringify(outUnterminated)}`,
  );
  assert.ok(!outUnterminated.includes(CANARY), `LEAK -> ${JSON.stringify(outUnterminated)}`);

  const closed = `first line\n"api_key":"${CANARY}"\nthird line`;
  const outClosed = redactCredentials(closed);
  assert.equal(
    outClosed,
    `first line\n"api_key":"${REDACTED}"\nthird line`,
    `the surrounding lines were not preserved -> ${JSON.stringify(outClosed)}`,
  );
  assert.ok(!outClosed.includes(CANARY), `LEAK -> ${JSON.stringify(outClosed)}`);
});

test("DEFECT-B DEFECT-F1: a value can NEVER reach past a newline, so the NEXT line's credential is still redacted", () => {
  // DEFECT F1, found by the independent final analyzer and reproduced here.
  // The value character class was `[^"\\]`, which MATCHES a newline, so the
  // CLOSED alternative crossed lines. An unterminated member on line 1 therefore
  // swallowed line 2's KEY NAME, which left line 2's credential in cleartext with
  // nothing left for the next match to key on:
  //     in  api_key":"C\ntoken":"C\nend
  //     out api_key":"<redacted>":"C\nend     <- the 2nd canary survived to disk
  // Both alternatives are now built from LINE_BREAK_SOURCE, so each line is
  // matched on its own. This test pins the LF case; the OTHER line separators
  // are pinned by the DEFECT-F1b test below, because fixing only "\n" is exactly
  // what left "\r", U+2028, U+2029, U+000B and U+000C leaking.
  const twoLines = `api_key":"${CANARY}\ntoken":"${CANARY}\nend`;
  const outTwoLines = redactCredentials(twoLines);
  assert.ok(!outTwoLines.includes(CANARY), `LEAK on the following line -> ${JSON.stringify(outTwoLines)}`);
  assert.equal(
    outTwoLines,
    `api_key":"${REDACTED}"\ntoken":"${REDACTED}"\nend`,
    `line 1 ate line 2's key name -> ${JSON.stringify(outTwoLines)}`,
  );

  // Three in a row, so the failure cannot hide behind a single boundary.
  const threeLines = `api_key":"${CANARY}\npassword":"${CANARY}\ntoken":"${CANARY}\nend`;
  const outThreeLines = redactCredentials(threeLines);
  assert.ok(!outThreeLines.includes(CANARY), `LEAK across three lines -> ${JSON.stringify(outThreeLines)}`);
  assert.equal(
    outThreeLines.split(REDACTED).length - 1,
    3,
    `expected exactly three redactions, one per line -> ${JSON.stringify(outThreeLines)}`,
  );

  // And the last line has no newline after it at all - the `$` anchor still holds.
  const trailing = `api_key":"${CANARY}\ntoken":"${CANARY}`;
  const outTrailing = redactCredentials(trailing);
  assert.ok(!outTrailing.includes(CANARY), `LEAK with no trailing newline -> ${JSON.stringify(outTrailing)}`);

  // NEGATIVE CONTROL: line-bounding must not mean "stop at the first line". A
  // credential that lives ONLY on line 2, with benign text around it, is still
  // redacted - otherwise this test could pass by the rule doing nothing at all.
  const secondLineOnly = `harmless header\napi_key":"${CANARY}"\nharmless footer`;
  const outSecondLine = redactCredentials(secondLineOnly);
  assert.ok(!outSecondLine.includes(CANARY), `LEAK on line 2 alone -> ${JSON.stringify(outSecondLine)}`);
  assert.ok(
    outSecondLine.includes("harmless header") && outSecondLine.includes("harmless footer"),
    `the non-credential lines were not preserved -> ${JSON.stringify(outSecondLine)}`,
  );
});

test("DEFECT-B DEFECT-F1b: EVERY line separator bounds the value, not just \\n", () => {
  // DEFECT F1b, found by the independent final analyzer. The F1 fix excluded only
  // "\n" from the value class while the terminator was `$`. JavaScript's `$` in
  // multiline mode ALSO stops at "\r", U+2028 and U+2029, and its `.` matches
  // U+000B and U+000C outright. The class and the terminator therefore disagreed
  // about five characters, and each disagreement was a real cross-line leak that
  // persisted through writeTrace -> disk -> readTrace:
  //     in  api_key":"C\rtoken":"C\rend
  //     out api_key":"<redacted>":"C\rend    <- 2nd canary survived to disk
  //
  // Worth recording WHY the obvious fix was not the fix: simply adding those five
  // characters to the class would have made the member match NOTHING AT ALL,
  // because `$` is not an anchor at a vertical tab - so both halves now come from
  // one LINE_BREAK_SOURCE constant, and the terminator is a lookahead over it.
  const SEPS: Array<[string, string]> = [
    ["LF", "\n"],
    ["CR", "\r"],
    ["CRLF", "\r\n"],
    ["LS", "\u2028"],
    ["PS", "\u2029"],
    ["VT", "\v"],
    ["FF", "\f"],
  ];

  for (const [name, sep] of SEPS) {
    // Family 1: value unterminated on its line, a second credential on the next.
    const cross = `api_key":"${CANARY}${sep}token":"${CANARY}${sep}end`;
    const outCross = redactCredentials(cross);
    assert.ok(
      !outCross.includes(CANARY),
      `LEAK across a ${name} separator -> ${JSON.stringify(outCross)}`,
    );
    assert.equal(
      outCross,
      `api_key":"${REDACTED}"${sep}token":"${REDACTED}"${sep}end`,
      `a ${name} separator was not treated as a line end, or was consumed -> ${JSON.stringify(outCross)}`,
    );

    // Family 2: the value ends in a DANGLING BACKSLASH at the line end. The
    // escape group needs a following character and `.` cannot cross a line end,
    // so before the fix this matched NEITHER alternative and leaked silently.
    const dangling = `api_key":"${CANARY}\\${sep}token":"${CANARY}${sep}end`;
    const outDangling = redactCredentials(dangling);
    assert.ok(
      !outDangling.includes(CANARY),
      `LEAK after a dangling backslash before ${name} -> ${JSON.stringify(outDangling)}`,
    );

    // Family 3: the key sits at end of line and its CLOSING QUOTE is on the next
    // line. The quote group used to sit before the whitespace, so nothing matched.
    const keyAtEol = `api_key${sep}": "${CANARY}"`;
    const outKeyAtEol = redactCredentials(keyAtEol);
    assert.ok(
      !outKeyAtEol.includes(CANARY),
      `LEAK when the key's closing quote is after a ${name} separator -> ${JSON.stringify(outKeyAtEol)}`,
    );
  }

  // A dangling backslash at ABSOLUTE END OF INPUT, with no line end at all.
  const eof = `api_key":"${CANARY}\\`;
  const outEof = redactCredentials(eof);
  assert.ok(!outEof.includes(CANARY), `LEAK at absolute EOF -> ${JSON.stringify(outEof)}`);

  // NEGATIVE CONTROL: a line separator must not stop the rule working, and a
  // non-credential must still survive. If the rule simply stopped matching
  // anything, every assertion above would pass for the wrong reason.
  const benignPerSep = SEPS.map(([, sep]) => `harmless header${sep}harmless footer`).join("");
  const outBenign = redactCredentials(benignPerSep);
  assert.equal(
    outBenign,
    benignPerSep,
    `line separators alone changed benign text -> ${JSON.stringify(outBenign)}`,
  );
  assert.ok(
    redactCredentials(`prose ${CANARY} prose`).includes(CANARY),
    "a canary that is not a credential must survive, or these checks are vacuous",
  );
});

test("DEFECT-B DEFECT-F1c: the FOUR separators JavaScript's \\s ignores are line breaks too", () => {
  // DEFECT F1c, found by the independent final analyzer's second NO PASS. The F1b
  // constant listed six line boundaries. NEL (U+0085), FS (U+001C), GS (U+001D)
  // and RS (U+001E) are line boundaries by the Unicode STerm definition and by
  // Python's str.splitlines, so the cross-line leak was still reachable by using
  // one of those as the separator instead of a newline.
  //
  // It surfaced in a SECOND position, not the one F1b fixed. The key's closing
  // quote is reached through `\\s*`, and JavaScript's `\\s` matches six of the ten
  // boundaries but NOT these four. So the same disagreement survived in the gap
  // between key and colon. The fix is the same shape: one LINE_BREAK_SOURCE feeds
  // both the value class, the escape class, the terminator AND the key gap.
  const SEPS: Array<[string, string]> = [
    ["NEL U+0085", "\u0085"],
    ["FS  U+001C", "\u001c"],
    ["GS  U+001D", "\u001d"],
    ["RS  U+001E", "\u001e"],
  ];

  for (const [name, sep] of SEPS) {
    // The cross-line shape: the key on line 1 must not eat the key on line 2.
    const crossLine = `api_key":"${CANARY}${sep}token":"${CANARY}${sep}end`;
    const outCross = redactCredentials(crossLine);
    assert.ok(
      !outCross.includes(CANARY),
      `LEAK across ${name} -> ${JSON.stringify(outCross)}`,
    );

    // The key-gap shape, the position F1b missed entirely.
    const keyGap = `api_key${sep}": "${CANARY}"`;
    const outGap = redactCredentials(keyGap);
    assert.ok(
      !outGap.includes(CANARY),
      `LEAK through the key gap at ${name} -> ${JSON.stringify(outGap)}`,
    );

    // The dangling-backslash shape.
    const dangling = `api_key":"${CANARY}\\${sep}token":"${CANARY}${sep}end`;
    const outDangling = redactCredentials(dangling);
    assert.ok(
      !outDangling.includes(CANARY),
      `LEAK through a dangling backslash at ${name} -> ${JSON.stringify(outDangling)}`,
    );
  }

  // DISCLOSED TRADE-OFF, PINNED. A raw line break INSIDE an otherwise-quoted value
  // leaves the tail behind: bounding a value to its own line is what closes the
  // cross-line defect, and the two ways out of that are both bad - span the break
  // and eat the next member's key (F1) or stop at it (this). The test pins the
  // behaviour so it cannot change silently, and so the limitations table in
  // docs/REPORT-CLUSTER.md cannot quietly go stale.
  for (const [name, sep] of SEPS) {
    const split = `api_key":"head${CANARY}${sep}tail${CANARY}" rest`;
    const outSplit = redactCredentials(split);
    assert.ok(
      !outSplit.includes(`head${CANARY}`),
      `the head of a split value must be redacted at ${name} -> ${JSON.stringify(outSplit)}`,
    );
    assert.ok(
      outSplit.includes(`tail${CANARY}`),
      `UNEXPECTED: the disclosed value-split tail stopped leaking at ${name}; the limitations table in docs/REPORT-CLUSTER.md is now stale and must be updated -> ${JSON.stringify(outSplit)}`,
    );
  }

  // NEGATIVE CONTROL: separators alone must never alter benign text, and a
  // canary that is not a credential must survive. Without these, a rule that
  // simply stopped matching would pass every assertion above for the wrong reason.
  const benign = SEPS.map(([, sep]) => `header${sep}footer`).join("");
  assert.equal(
    redactCredentials(benign),
    benign,
    "the four separators alone changed benign text",
  );
  assert.ok(
    redactCredentials(`prose ${CANARY} prose`).includes(CANARY),
    "a canary that is not a credential must survive, or these checks are vacuous",
  );
});

test("DEFECT-B DEFECT-F1d: ALL FOUR gaps between a key and its value obey the SAME line-boundary set", () => {
  // DEFECT F1d, found by the independent final analyzer's third NO PASS.
  //
  // F1b fixed the key-to-closing-quote gap. F1c widened the set of line boundaries
  // and, correctly, also covered that gap for NEL/FS/GS/RS. But the SAME pattern
  // had THREE MORE gaps, each still written as a bare `\\s`:
  //
  //     gap 1  key        -> closing quote
  //     gap 2  close quote-> colon          <-- this one shipped a full leak
  //     gap 3  colon      -> value quote
  //     (and the gap before `:` in the no-quote branch)
  //
  // Because JavaScript's `\\s` matches only six of the ten line boundaries,
  // `"api_key"` + NEL + `: "value"` never matched at all, and a COMPLETE
  // credential - key, colon, quotes and all - was persisted to the trace store
  // intact. The single-source invariant was documented in three places and
  // violated in the fourth, which is the strongest possible argument for testing
  // every position rather than the one that was just found.
  const SEPS: Array<[string, string]> = [
    ["LF   U+000A", "\n"],
    ["CR   U+000D", "\r"],
    ["CRLF", "\r\n"],
    ["LS   U+2028", "\u2028"],
    ["PS   U+2029", "\u2029"],
    ["VT   U+000B", "\v"],
    ["FF   U+000C", "\f"],
    ["NEL  U+0085", "\u0085"],
    ["FS   U+001C", "\u001c"],
    ["GS   U+001D", "\u001d"],
    ["RS   U+001E", "\u001e"],
  ];

  // Every shape below is a different placement of the separator in a different
  // gap. All of them must be redacted, whatever the separator is.
  const GAPS: Array<[string, (s: string) => string]> = [
    ["gap1 key<SEP>quote", (s) => `api_key${s}": "${CANARY}"`],
    ["gap2 quote<SEP>colon", (s) => `"api_key"${s}: "${CANARY}"`],
    ["gap3 colon<SEP>value", (s) => `"api_key":${s}"${CANARY}"`],
    ["gap2+3 both", (s) => `"api_key"${s}:${s}"${CANARY}"`],
    ["gap1+2 no quotes", (s) => `api_key${s}: ${CANARY}`],
    // A single-quoted KEY with a double-quoted VALUE is in contract: both key
    // quotes are `(["'])?`. A single-quoted VALUE is not, and is not tested here
    // - the value scanner deliberately requires `"`. That asymmetry is a known,
    // separately listed limit, not a gap leak.
    ["gap1 single-quoted key", (s) => `'api_key'${s}: "${CANARY}"`],
    // An UNQUOTED value is the TEXT rule's job, not the fragment rule's - the
    // fragment rule's contract is a double-quoted value. It is listed here because
    // that text rule had the same bare-`\s` gap and leaked the same way, and
    // because a regression test that skips it would leave that gap unguarded.
    ["unquoted value (text rule)", (s) => `api_key${s}: ${CANARY}`],
  ];

  for (const [sepName, sep] of SEPS) {
    for (const [gapName, build] of GAPS) {
      const input = build(sep);
      const out = redactCredentials(input);
      assert.ok(
        !out.includes(CANARY),
        `LEAK ${sepName} / ${gapName} -> ${JSON.stringify(out)}`,
      );
    }
  }

  // NEGATIVE CONTROL 1: the separators alone must not alter ordinary text. If the
  // rule were matching too much, this is where it would show.
  const benign = SEPS.map(([, sep]) => `alpha${sep}beta${sep}gamma`).join("");
  assert.equal(
    redactCredentials(benign),
    benign,
    "the separators alone changed benign text, so the redaction above proves nothing",
  );

  // NEGATIVE CONTROL 2: a canary that is not a credential must survive, so the
  // assertions above cannot be passing because everything is being deleted.
  assert.ok(
    redactCredentials(`prose ${CANARY} prose`).includes(CANARY),
    "a non-credential canary must survive, or these checks are vacuous",
  );
});

test("DEFECT-B DEFECT-F1d-PERF: a long gap after a key is LINEAR, not quadratic", () => {
  // DEFECT F1d, second half. The F1c fix wrote the key gap as an ALTERNATION
  // over two overlapping character sets: `(?:\s|[LINE_BREAK_SOURCE])*`. The two
  // branches overlap, because `\s` already contains \n \r \v \f \u2028 \u2029. A
  // star over an overlapping alternation is ambiguous and the engine retries it.
  //
  // Measured on a 32 kB run of `api_key` followed by spaces, `redactCredentials`
  // took 1829 ms where the pre-change module took 0.23 ms - a factor of 8000, and
  // growing roughly with the square of the gap. `redactCredentials` is applied to
  // arbitrary untrusted text, including `session_id`, `provider` and `model` in
  // the trace writer, so a single 32 kB field blocked the event loop for seconds.
  // That is a local denial of service, and it was introduced by the fix.
  //
  // The gap is now ONE character class, which cannot be ambiguous. This test pins
  // the SHAPE of the cost curve rather than an absolute time, so it stays
  // meaningful on a slow machine: quadrupling the input must not multiply the
  // time by much more than a small constant. A quadratic curve grows by ~16x when
  // the input grows 4x, which fails this by an enormous margin.
  const timeGap = (n: number): number => {
    const input = `api_key${" ".repeat(n)}x`;
    const started = process.hrtime.bigint();
    redactCredentials(input);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };

  // Warm up so JIT compilation is not charged to the first measurement.
  timeGap(2000);

  const small = timeGap(8000);
  const large = timeGap(32000); // 4x the input
  const ratio = large / Math.max(small, 0.01);

  // Linear is ~4x. A little slack for noise and for the constant cost at small n.
  // Quadratic would be ~16x; the broken version measured far worse than that.
  assert.ok(
    ratio < 8,
    `gap cost is super-linear: 8k took ${small.toFixed(2)} ms, 32k took ${large.toFixed(2)} ms (x${ratio.toFixed(1)})`,
  );

  // NEGATIVE CONTROL: the same test on a realistic payload must be fast in
  // absolute terms too, so this cannot pass merely because both numbers are tiny
  // and noisy.
  const realistic = timeGap(8000);
  assert.ok(
    realistic < 250,
    `an 8 kB gap took ${realistic.toFixed(2)} ms, which is too slow for a telemetry field`,
  );
});

test("DEFECT-B DEFECT-F1d-LIMIT: an EMPTY value head means the WHOLE credential survives - pinned, not hidden", () => {
  // The bound-a-value-to-its-line rule has one cost, and the disclosure for it was
  // UNDERSTATED. The previous wording said "the tail of the credential survives",
  // which describes `api_key":"<C1><SEP><C2>`. The degenerate case is worse: when
  // the separator is the FIRST character of the value there is no head at all, so
  // `api_key":"<SEP><C>` leaves the ENTIRE credential value on disk with no key
  // to hang on.
  //
  // This is not fixed here, and that is a decision, not an oversight. It is the
  // arithmetic of the fix: an unterminated value has to be bounded somehow, and the
  // alternative - spanning the break - is the defect F1, which is strictly worse
  // because it destroys the ability to match every later member at all. Widening
  // the rule to swallow keyless trailing text would redact operator prose.
  //
  // So the behaviour is PINNED, which is what was missing: if a future change
  // alters it, this test fails and the limitations table has to be updated with
  // it. That is the whole point of writing it down.
  for (const [sepName, sep] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["NEL", "\u0085"],
    ["RS", "\u001e"],
  ] as Array<[string, string]>) {
    const out = redactCredentials(`api_key":"${sep}${CANARY}`);
    assert.ok(
      out.includes(CANARY),
      `the empty-head case no longer leaves the credential (${sepName}) -> ${JSON.stringify(out)}. ` +
        `If that is an improvement, the limitations table in FINAL.md and ` +
        `docs/REPORT-CLUSTER.md is now STALE and must be updated.`,
    );
  }

  // The mid-value form, for contrast: the head is redacted and the tail is not.
  const split = redactCredentials(`api_key":"aa${CANARY}bb${CANARY}cc"`);
  assert.ok(
    !split.includes(`aa${CANARY}bb`),
    "the head of a split value should still be redacted",
  );

  // NEGATIVE CONTROL: for WELL-FORMED JSON the break is escaped, so the whole
  // value including both halves is redacted. The limit is about RAW breaks in
  // malformed input, and this is what proves that, rather than an assumption.
  const wellFormed = redactCredentials(`{"api_key":"aa${CANARY}bb${CANARY}cc"}`);
  assert.ok(
    !wellFormed.includes(CANARY),
    `well-formed JSON with an escaped break must be fully redacted -> ${JSON.stringify(wellFormed)}`,
  );
});

/**
 * DEFECT-F1e - the SIXTH boundary decision, and the only one that ate a KEY.
 *
 * The five before it were all about a GAP: what may sit between a key, its `:`
 * and its value. This one is the mirror image - what may sit INSIDE an unquoted
 * value and therefore must END one. Written as `[^\s,;]+` that class stops at
 * the six characters `\s` covers and keeps going through NEL, FS, GS and RS, so
 * an unquoted value run crossed those boundaries, swallowed the NEXT member's
 * key name, and left that member's whole credential in cleartext with nothing
 * left to match on.
 *
 * This is NOT the disclosed "a tail survives" limit in DEFECT-F1d-LIMIT. There,
 * the credential has no key and only a fragment survives. Here the entire next
 * credential survives, which is the outcome redaction exists to prevent.
 *
 * The fix routes the value class through the same source as the gap class, so
 * the two can no longer disagree about what a line boundary is.
 */
test("DEFECT-B DEFECT-F1e: an UNQUOTED value stops at EVERY line boundary, so the next member's key is never eaten", () => {
  const FOUR = ["\u0085", "\u001c", "\u001d", "\u001e"]; // the four \s omits
  const ALL = ["\n", "\r", "\r\n", "\u2028", "\u2029", "\v", "\f", ...FOUR];

  for (const sep of ALL) {
    // The member BEFORE the boundary, then a second member whose key must survive
    // being used as the tail of the first one's value.
    const out = redactCredentials(`api_key: AA${sep}token: ${CANARY}BB`);
    assert.ok(
      !out.includes(CANARY),
      `an unquoted value must stop at ${JSON.stringify(sep)} -> ${JSON.stringify(out)}`,
    );
    assert.ok(
      out.includes("token"),
      `the SECOND member's key must survive the boundary ${JSON.stringify(sep)} -> ${JSON.stringify(out)}`,
    );
  }

  // The same shape through the auth-scheme branch, which is a separate alternative
  // inside SECRET_VALUE and could therefore have been left behind.
  for (const sep of FOUR) {
    const out = redactCredentials(`Authorization: Bearer AA${sep}token: ${CANARY}BB`);
    assert.ok(
      !out.includes(CANARY),
      `the Bearer branch must stop at ${JSON.stringify(sep)} -> ${JSON.stringify(out)}`,
    );
  }

  // NEGATIVE CONTROL: SPACE is not a line boundary, so the value DOES run to the
  // next space and the two-member shape behaves exactly as it always did. If this
  // assertion ever changes, the fix has grown past its stated contract.
  const spaced = redactCredentials(`api_key: AA token: ${CANARY}BB`);
  assert.ok(
    !spaced.includes(CANARY),
    `SPACE still ends a value, so the second member is still redacted -> ${JSON.stringify(spaced)}`,
  );

  // NEGATIVE CONTROL: a canary that is not a credential MUST survive, or the whole
  // test could pass by the function destroying everything it is given.
  const prose = `a note mentioning ${CANARY} in plain text`;
  assert.equal(
    redactCredentials(prose),
    prose,
    "prose that merely mentions a canary must be returned byte for byte",
  );

  // NEGATIVE CONTROL: a benign run of the four characters must not alter benign text
  // by itself, so the assertions above are about the VALUE and not about noise.
  const benign = `alpha${FOUR.join("")}omega`;
  assert.equal(
    redactCredentials(benign),
    benign,
    "the four characters alone must not change text that carries no credential",
  );
});

test("DEFECT-B DEFECT-F1f: the auth-SCHEME gap obeys the same boundary set, so `Bearer` + any break + token still redacts the token", () => {
  // F1e closed the value END. This is the gap INSIDE the value, between the
  // scheme word and the credential: `Bearer`, then a separator, then the token.
  // It was a bare `\s`, which covers 6 of the 10 boundaries, so on NEL / FS /
  // GS / RS the branch did not engage, the value stopped at `Bearer`, and the
  // token survived with nothing left to match on - reaching disk through
  // session_id / provider / model / cache_evidence.
  //
  // Note the regression this test also pins: `authorization: Bearer<NEL>tok`
  // was SAFE at HEAD, because at HEAD the unquoted value ran straight through
  // NEL and took the token with it. Narrowing the value class in F1e made the
  // bare `\s` in the scheme gap load-bearing for the first time, and that is
  // what exposed it. So this is a defect F1e introduced and this test keeps it
  // from being reintroduced by the next narrowing.
  const TEN = ["\u0085", "\u001c", "\u001d", "\u001e", "\n", "\r", "\u2028", "\u2029", "\v", "\f"];
  for (const sep of TEN) {
    const tag = `U+${sep.codePointAt(0)!.toString(16).padStart(4, "0")}`;
    // SCOPE, precisely: the scheme branch in SECRET_VALUE only ever runs after a
    // KEY, so the keyed forms are what it decides.
    for (const scheme of ["Bearer", "Basic", "Token", "Digest"]) {
      const keyed = `authorization: ${scheme}${sep}${CANARY}`;
      assert.ok(
        !redactCredentials(keyed).includes(CANARY),
        `keyed ${scheme} + ${tag} leaked the token`,
      );
    }
    // A BARE scheme word is a different contract. Only `Bearer` is recognised
    // without a key, by BEARER_PATTERN, because a bare bearer token's shape is
    // distinctive; `Basic <base64>` and `Token <word>` are not, and redacting
    // them unanchored would mangle ordinary text. So only Bearer is asserted
    // here, and the bare forms of the other three are deliberately NOT claimed.
    const bareBearer = `Bearer${sep}${CANARY}`;
    assert.ok(
      !redactCredentials(bareBearer).includes(CANARY),
      `bare Bearer + ${tag} leaked the token`,
    );
  }
  // NEGATIVE CONTROL 1: prose that merely mentions the scheme word and the
  // marker, with no credential shape, must come back untouched. Without this the
  // assertions above could pass by the rule redacting far too much.
  const prose = `the word bearer and the word ${CANARY} appear in ordinary prose`;
  assert.equal(redactCredentials(prose), prose);
  // NEGATIVE CONTROL 2: a scheme word with a NORMAL space still behaves exactly
  // as it did before this change - this fix is additive, not a behaviour swap.
  const spaced = `authorization: Bearer ${CANARY}`;
  assert.ok(!redactCredentials(spaced).includes(CANARY));
  // NEGATIVE CONTROL 3: an unterminated value still consumes only its OWN line
  // (the A5 trade-off is unchanged by F1f).
  const a5 = `{"api_key":"${CANARY}\\"} tail`;
  assert.ok(!redactCredentials(a5).includes(CANARY));
});

test("DEFECT-B INVARIANT: every `\\s` in every pattern is INSIDE a character class - no rule types a line boundary by hand", () => {
  // This is the check that should have existed before F1. Six defects in a row -
  // F1, F1b, F1c, F1d, F1e, F1f - each had one cause: a hand-written decision
  // about what a line boundary is, disagreeing with the others. Each was found
  // by a person reading the file, which is no reason to expect the seventh not
  // to arrive the same way.
  //
  // The rule is NOT "no \s anywhere". After interpolation `\s` is still present,
  // because it is one MEMBER of the shared ten-boundary set rather than a
  // separate decision - and that is exactly what a shared set is for. The rule is
  // that every `\s` sits inside a character class:
  //   `[^\s...,;]` / `[\s...]`  -> one of the ten, agreeing with every other by
  //                                construction. Correct.
  //   bare `\s` / `\s*` / `\s+` -> a SEPARATE hand-typed decision about the same
  //                                concept. This is what F1e and F1f were.
  //
  // It is an assertion about SOURCE TEXT, so it cannot be satisfied by a passing
  // behaviour test elsewhere and cannot be fooled by a slow machine.
  const bareWhitespace: string[] = [];
  for (const [name, source] of Object.entries(PATTERN_SOURCES)) {
    // Walk the source tracking character-class depth. `[` opens a class and `]`
    // closes it; inside a class a `]` may appear first (a leading `]` is a
    // literal), so remember whether anything followed the `[`.
    let depth = 0;
    let classJustOpened = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (ch === "[") {
        depth++;
        classJustOpened = true;
        continue;
      }
      if (ch === "]" && depth > 0 && !classJustOpened) {
        depth--;
        classJustOpened = false;
        continue;
      }
      classJustOpened = false;
      if (ch === "\\" && source[i + 1] === "s" && depth === 0) {
        bareWhitespace.push(`${name} at offset ${i}`);
        i++; // consume the `s` too
      }
    }
  }
  assert.deepEqual(
    bareWhitespace,
    [],
    `these patterns use \\s OUTSIDE a character class, i.e. they decide a line ` +
      `boundary by hand: ${bareWhitespace.join("; ")}. Take the separator from ` +
      `KEY_STOP_CLASS, or wrap it in brackets so it joins the shared set.`,
  );
  // The census must not be vacuous: it has to be actually looking at patterns,
  // and at least one of them must still contain a `\s` that the scanner had to
  // classify as in-class. If either of these fails the check above is a no-op.
  assert.ok(
    Object.keys(PATTERN_SOURCES).length >= 7,
    "the pattern census is suspiciously small - is the export wired up?",
  );
  const inClass = Object.values(PATTERN_SOURCES).filter((s) => s.includes("[\\s") || s.includes("[^\\s"));
  assert.ok(
    inClass.length >= 3,
    `expected several patterns to carry the shared class, found ${inClass.length}`,
  );
});

test("DEFECT-B: an escaped quote inside a value does not end it early", () => {
  // If the value scanner stopped at the first `\"`, a secret could be pushed past
  // it into what the scanner believes is trailing text.
  const escaped = `api_key":"pre\\"${CANARY}" trailing`;
  const outEscaped = redactCredentials(escaped);
  assert.ok(!outEscaped.includes(CANARY), `LEAK through an escaped quote -> ${JSON.stringify(outEscaped)}`);
  assert.equal(
    outEscaped,
    `api_key":"${REDACTED}" trailing`,
    `the value was cut at the escaped quote and the tail leaked -> ${JSON.stringify(outEscaped)}`,
  );

  // And the structural path must still see through an escaped quote in a SIBLING
  // value, so it does not mistake the rest of the object for the end of it.
  const json = `{"note":"a \\"b\\" c","api_key":"${CANARY}"}`;
  assert.equal(
    redactCredentials(json),
    `{"note":"a \\"b\\" c","api_key":"${REDACTED}"}`,
    `an escaped quote in a sibling value confused the structural path`,
  );
});

test("DEFECT-B: the fragment pass is IDEMPOTENT - an already-redacted member is a fixed point", () => {
  // A second pass over an already-stored preview must be a byte-identical no-op.
  // This is the specific risk of a fallback that re-emits captured text: if it
  // normalised a quote instead of re-emitting it, the second pass would differ.
  const inputs = [
    ...BYPASS_SHAPES.map((c) => c.input),
    ...BYPASS_SHAPES.map((c) => c.expect),
    `api_key":"${REDACTED}"`,
    `{"api_key":"${REDACTED}"}`,
    `api_key":"${REDACTED}" then token":"${REDACTED}" end`,
  ];
  for (const input of inputs) {
    const once = redactCredentials(input);
    const twice = redactCredentials(once);
    assert.equal(twice, once, `NOT IDEMPOTENT for ${JSON.stringify(input)}: once=${JSON.stringify(once)} twice=${JSON.stringify(twice)}`);
  }
  // The contract named explicitly, as the task states it: a redacted member in
  // well-formed JSON must stay exactly that.
  assert.equal(
    redactCredentials(`{"api_key":"${REDACTED}"}`),
    `{"api_key":"${REDACTED}"}`,
    "an already-redacted JSON member must be returned byte-identical",
  );
});

test("NEGATIVE CONTROL (DEFECT-B): malformed JSON with NO credential survives byte-identical", () => {
  // The fallback runs on EVERY string now, including prose, so "input that is
  // not JSON" is the main new false-positive surface. These must be returned
  // untouched - a redaction marker appearing in any of them is a corruption.
  const untouched: Array<[string, string]> = [
    ["trailing comma", `{"a":1,}`],
    ["unclosed nested array", `{"a":[1,2}`],
    ["member with no value", `{ "token":  }`],
    ["a lone brace", "{"],
    ["a lone bracket", "["],
    ["JSON5 comment", `{ /* note */ "a": 1 }`],
    ["ordinary JSON, irregular spacing", `{ "name":  "demo",  "count":3, "nested": { "ok": true }, "list": [1, 2] }`],
    ["a quote between the key and the colon, with no value", `the log line was "api_key" : missing from the request`],
    ["a quote between the key and the colon, then prose", `config: the note field is where the api_key rotation status goes`],
  ];
  for (const [label, text] of untouched) {
    const out = redactCredentials(text);
    assert.equal(out, text, `OVER-REDACTION (${label}): ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
    assert.ok(!out.includes(REDACTED), `OVER-REDACTION (${label}): a marker appeared -> ${JSON.stringify(out)}`);
  }
});

test("NEGATIVE CONTROL (DEFECT-B): prose that merely CONTAINS a secret word is untouched", () => {
  // `\b` is the only thing standing between this fix and a redactor that eats
  // half the documentation. Each string contains a key word in ordinary use and
  // must come back exactly as written.
  const prose: string[] = [
    "the password reset flow sends an email",
    "api-key rotation policy for this service",
    "token bucket rate limiter notes",
    "the bearer walked through the gate",
    "secret santa gift exchange plan",
    "private key escrow procedure is documented",
    "authorization header parsing rules",
    "client_secret rotation is quarterly",
  ];
  for (const text of prose) {
    const out = redactCredentials(text);
    assert.equal(out, text, `OVER-REDACTION: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
    assert.ok(!out.includes(REDACTED), `OVER-REDACTION: a marker appeared in ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
});

test("NEGATIVE CONTROL (DEFECT-B): a PUBLIC field whose name contains a key word keeps its value", () => {
  // The contract is a CLOSED list of key names. `token_count` / `password_hint` /
  // `tokenizer` are ordinary telemetry data, and `\b` must keep them out - in
  // particular through the new fragment pass, which is the rule most likely to
  // match a bare word. The canary must SURVIVE, which is the mirror arm.
  const publicFields: string[] = [
    `{"token_count":"${CANARY}"}`,
    `{"password_hint":"${CANARY}"}`,
    `{"tokenizer":"${CANARY}"}`,
    `{"tokens":"${CANARY}"}`,
    `{"mytoken":"${CANARY}"}`,
    `{"secretary":"${CANARY}"}`,
    `{"api_keys_used":["${CANARY}"]}`,
    `{"bearer_plant":"${CANARY}"}`,
    // the same names as brace-less FRAGMENTS, which is the new code path
    `token_count":"${CANARY}"`,
    `password_hint":"${CANARY}"`,
  ];
  for (const text of publicFields) {
    const out = redactCredentials(text);
    assert.equal(out, text, `OVER-REDACTION: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
    assert.ok(out.includes(CANARY), `the canary was eaten from a PUBLIC field ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
  }
});

test("NEGATIVE CONTROL (DEFECT-B): the harness itself can detect an unmasked canary", () => {
  // The mandatory positive control for this block, stated as its own test. It
  // feeds the SAME canary through a path that deliberately does NOT redact it and
  // asserts the canary is visible there. That is what makes every
  // `!out.includes(CANARY)` above a real measurement rather than a tautology: if
  // the scanner ever stopped redacting, these assertions would go red, and this
  // test proves the detector is not inert.
  const UNMASKED = `api_key":"${CANARY}`;

  // 1. The detector sees the canary when nothing has redacted it.
  assert.ok(
    UNMASKED.includes(CANARY),
    "the unmasked probe does not contain the canary: the leak assertions in this file are vacuous",
  );

  // 2. And the redactor really does remove that exact string.
  const masked = redactCredentials(UNMASKED);
  assert.ok(!masked.includes(CANARY), `LEAK -> ${JSON.stringify(masked)}`);

  // 3. The two must differ ONLY by redaction, never by emptying: a control that
  //    redacted by deleting the whole string would also satisfy (2).
  assert.notEqual(masked, "", "the redactor emptied the string rather than redacting it");
  assert.ok(
    masked.includes("api_key"),
    `the KEY was lost, so the stored row would no longer be diagnosable -> ${JSON.stringify(masked)}`,
  );

  // 4. Same probe under a non-secret key: the canary MUST remain visible, which
  //    is the mirror arm proving the matcher discriminates rather than deleting.
  const inert = redactCredentials(`nothing":"${CANARY}`);
  assert.ok(
    inert.includes(CANARY),
    `the matcher is not discriminating - a non-secret key lost its value -> ${JSON.stringify(inert)}`,
  );
});
