/**
 * Loss-aware query normalization (TASK.md §19, contract module `normalize.ts`).
 *
 * The property under test is LOSS-AWARENESS, not "nice tokens": for every input
 * class the original query must survive verbatim, every searchable part must
 * reach `terms`, and the forms FTS5 cannot match on its own must be kept whole
 * in `compoundTerms`. Every negative rule (no ASCII folding) has a positive twin
 * (the Cyrillic term survives as Cyrillic), so a normalizer that folded
 * everything to Latin could not pass this file by accident.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { NORMALIZE_LIMITS, containsToken, normalizeQuery } from "../src/core/normalize.ts";
import { MAX_QUERY_TOKEN_CHARS, MAX_QUERY_TOKENS } from "../src/core/text.ts";

/** Every case TASK.md §19 names, plus the shapes the contract spells out. */
const CASES: Array<{ label: string; raw: string }> = [
  { label: "Windows path", raw: String.raw`C:\Users\me\file.ts` },
  { label: "UNC path", raw: String.raw`\\server\share\x` },
  { label: "camelCase identifier", raw: "memorySearchQuery" },
  { label: "PascalCase identifier", raw: "MemoryStore" },
  { label: "acronym + word", raw: "HTTPServer" },
  { label: "SCREAMING_SNAKE constant", raw: "MAX_QUERY_TOKENS" },
  { label: "snake_case", raw: "session_id" },
  { label: "kebab-case", raw: "near-duplicate" },
  { label: "dotted event name", raw: "session.tool.success" },
  { label: "version with v prefix", raw: "v2.0.22" },
  { label: "bare version", raw: "0.2.0" },
  { label: "Russian text", raw: "память поиск" },
  { label: "mixed technical text", raw: String.raw`fix: BLACKBIRD_LIMIT in C:\Users\me\opencode.json (v2.0.22)` },
];

test("NORMALIZE_LIMITS reuses the v1 FTS caps instead of inventing new ones", () => {
  assert.equal(NORMALIZE_LIMITS.maxTerms, MAX_QUERY_TOKENS);
  assert.equal(NORMALIZE_LIMITS.maxTerms, 32);
  assert.equal(NORMALIZE_LIMITS.maxTermChars, MAX_QUERY_TOKEN_CHARS);
  assert.equal(NORMALIZE_LIMITS.maxTermChars, 64);
});

test("every case keeps the original query verbatim and produces at least one term", () => {
  for (const { label, raw } of CASES) {
    const q = normalizeQuery(raw);
    assert.equal(q.original, raw, `${label}: original must be verbatim`);
    assert.ok(q.terms.length > 0, `${label}: produced no terms`);
    for (const term of q.terms) {
      assert.equal(typeof term, "string");
      assert.notEqual(term, "", `${label}: empty term`);
    }
  }
});

test("a Windows path is kept whole as a compound and also split into parts", () => {
  const q = normalizeQuery(String.raw`C:\Users\me\file.ts`);
  assert.ok(
    q.compoundTerms.includes(String.raw`c:\users\me\file.ts`),
    `expected the whole path as a compound, got ${JSON.stringify(q.compoundTerms)}`,
  );
  for (const part of ["c", "users", "me", "file", "ts"]) {
    assert.ok(q.terms.includes(part), `expected term ${part} in ${JSON.stringify(q.terms)}`);
  }
  // The dotted whole form must NOT be a plain term: FTS5's unicode61 tokenizer
  // indexed it as three tokens, so sending the dotted string matches nothing.
  assert.equal(q.terms.includes(String.raw`c:\users\me\file.ts`), false);
});

test("a UNC path keeps its \\\\server\\share prefix", () => {
  const q = normalizeQuery(String.raw`\\server\share\x`);
  assert.ok(
    q.compoundTerms.includes(String.raw`\\server\share\x`),
    `expected the UNC path whole, got ${JSON.stringify(q.compoundTerms)}`,
  );
  for (const part of ["server", "share", "x"]) {
    assert.ok(q.terms.includes(part), `expected term ${part} in ${JSON.stringify(q.terms)}`);
  }
});

test("code identifiers contribute the WHOLE token and its subtokens", () => {
  // The whole lowercased form is what the FTS5 index actually holds
  // (unicode61 folds memorySearchQuery to one token `memorysearchquery`), so
  // dropping it would make the subtokens unable to match anything.
  const camel = normalizeQuery("memorySearchQuery");
  assert.ok(camel.terms.includes("memorysearchquery"), JSON.stringify(camel.terms));
  for (const part of ["memory", "search", "query"]) {
    assert.ok(camel.terms.includes(part), `expected ${part} in ${JSON.stringify(camel.terms)}`);
  }

  const pascal = normalizeQuery("MemoryStore");
  assert.ok(pascal.terms.includes("memorystore"), JSON.stringify(pascal.terms));
  assert.ok(pascal.terms.includes("memory"));
  assert.ok(pascal.terms.includes("store"));

  const acronym = normalizeQuery("HTTPServer");
  assert.ok(acronym.terms.includes("httpserver"), JSON.stringify(acronym.terms));
  assert.ok(acronym.terms.includes("http"), JSON.stringify(acronym.terms));
  assert.ok(acronym.terms.includes("server"), JSON.stringify(acronym.terms));
});

test("snake_case, kebab-case and SCREAMING_SNAKE are compounds plus subtokens", () => {
  const snake = normalizeQuery("session_id");
  assert.deepEqual(snake.compoundTerms, ["session_id"]);
  assert.deepEqual(snake.terms, ["session", "id"]);

  const kebab = normalizeQuery("near-duplicate");
  assert.deepEqual(kebab.compoundTerms, ["near-duplicate"]);
  assert.deepEqual(kebab.terms, ["near", "duplicate"]);

  const screaming = normalizeQuery("MAX_QUERY_TOKENS");
  assert.deepEqual(screaming.compoundTerms, ["max_query_tokens"]);
  assert.deepEqual(screaming.terms, ["max", "query", "tokens"]);
});

test("an OpenCode event name stays whole AND yields its three subtokens", () => {
  const q = normalizeQuery("session.tool.success");
  assert.deepEqual(q.compoundTerms, ["session.tool.success"]);
  assert.deepEqual(q.terms, ["session", "tool", "success"]);
  // The compound is NOT a search term: unicode61 split it at the dots already.
  assert.equal(q.terms.includes("session.tool.success"), false);
});

test("version strings are compounds, with their numeric segments as terms", () => {
  const withPrefix = normalizeQuery("v2.0.22");
  assert.deepEqual(withPrefix.compoundTerms, ["v2.0.22"]);
  assert.deepEqual(withPrefix.terms, ["v2", "0", "22"]);

  const bare = normalizeQuery("0.2.0");
  assert.deepEqual(bare.compoundTerms, ["0.2.0"]);
  assert.deepEqual(bare.terms, ["0", "2"]);
});

test("non-ASCII survives round-trip: Cyrillic is never transliterated", () => {
  const q = normalizeQuery("Память память ПОИСК");
  assert.equal(q.original, "Память память ПОИСК");
  assert.ok(q.terms.includes("память"), `Cyrillic term lost: ${JSON.stringify(q.terms)}`);
  assert.ok(q.terms.includes("поиск"), `Cyrillic term lost: ${JSON.stringify(q.terms)}`);
  // Deduped by lowercased key: "Память" and "память" are the same term.
  assert.equal(q.terms.filter((t) => t === "память").length, 1);

  // The positive twin of "no ASCII folding": no Latin transliteration exists.
  for (const forbidden of ["pamyat", "pamjat", "pamyat'", "poisk", "POISK"]) {
    assert.equal(q.terms.includes(forbidden), false, `transliterated term ${forbidden} present`);
  }
  for (const term of q.terms) {
    assert.match(term, /[^\x00-\x7F]/, `term ${term} is pure ASCII from a Cyrillic query`);
  }

  // Diacritics are not stripped either.
  const diacritics = normalizeQuery("naïve café");
  assert.ok(diacritics.terms.includes("naïve"), JSON.stringify(diacritics.terms));
  assert.ok(diacritics.terms.includes("café"), JSON.stringify(diacritics.terms));
  assert.equal(diacritics.terms.includes("naive"), false);
  assert.equal(diacritics.terms.includes("cafe"), false);
});

test("empty and whitespace-only input never throws and yields nothing to search", () => {
  for (const raw of ["", "   ", "\t\n", "...", "!!!", "---", String.raw`\\`]) {
    const q = normalizeQuery(raw);
    assert.deepEqual(q.terms, [], `terms not empty for ${JSON.stringify(raw)}`);
    assert.deepEqual(q.compoundTerms, [], `compoundTerms not empty for ${JSON.stringify(raw)}`);
    assert.equal(q.original, raw, "original must stay verbatim even when nothing is searchable");
  }
  // Non-string input is contained, not thrown on.
  for (const bad of [undefined, null, 42, {}, [] as unknown]) {
    const q = normalizeQuery(bad as unknown as string);
    assert.deepEqual(q.terms, []);
    assert.deepEqual(q.compoundTerms, []);
  }
});

test("normalizeQuery is idempotent, on the original and on its own output", () => {
  for (const { label, raw } of CASES) {
    const first = normalizeQuery(raw);

    // (a) re-running on the preserved original reproduces the object exactly.
    const again = normalizeQuery(first.original);
    assert.deepEqual(again.terms, first.terms, `${label}: terms changed on re-run`);
    assert.deepEqual(again.compoundTerms, first.compoundTerms, `${label}: compounds changed on re-run`);

    // (b) re-running on its own OUTPUT (terms + compounds re-joined, as a
    // caller that stored the normalized query would do) preserves the term set.
    const rebuilt = normalizeQuery([...first.terms, ...first.compoundTerms].join(" "));
    assert.deepEqual(
      [...rebuilt.terms].sort(),
      [...first.terms].sort(),
      `${label}: re-tokenizing the output lost or invented terms`,
    );
    assert.deepEqual(
      [...rebuilt.compoundTerms].sort(),
      [...first.compoundTerms].sort(),
      `${label}: re-tokenizing the output lost or invented compounds`,
    );
  }
});

test("terms are deduped, lowercased and kept in first-appearance order", () => {
  const q = normalizeQuery("Beta alpha BETA gamma Alpha");
  assert.deepEqual(q.terms, ["beta", "alpha", "gamma"]);
});

test("the term cap is enforced and documented, and compounds are capped too", () => {
  const many = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
  const q = normalizeQuery(many);
  assert.equal(q.terms.length, NORMALIZE_LIMITS.maxTerms);
  assert.equal(q.terms[0], "w0");

  const compounds = Array.from({ length: 40 }, (_, i) => `a${i}.b`).join(" ");
  const cq = normalizeQuery(compounds);
  assert.ok(cq.compoundTerms.length <= NORMALIZE_LIMITS.maxTerms);
  // Filling `terms` must not stop compounds from being collected.
  assert.equal(cq.compoundTerms.length, NORMALIZE_LIMITS.maxTerms);
});

test("per-term length is capped on CODE POINTS, so no surrogate pair is cut", () => {
  // 200 astral letters (U+1D400, category Lu) = 400 UTF-16 units, 200 code
  // points. Slicing on UTF-16 units, as text.ts does, would end mid-pair.
  const astral = "\u{1D400}".repeat(200);
  const q = normalizeQuery(astral);
  assert.equal(q.terms.length, 1);
  const term = q.terms[0];
  assert.equal(Array.from(term).length, NORMALIZE_LIMITS.maxTermChars);
  assert.equal(Array.from(term).filter((c) => c.codePointAt(0)! > 0xffff).length, NORMALIZE_LIMITS.maxTermChars);
  // No lone surrogate anywhere in the output.
  for (const t of q.terms) {
    for (let i = 0; i < t.length; i++) {
      const code = t.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = t.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${i} in ${JSON.stringify(t)}`);
        i++;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `lone low surrogate at ${i} in ${JSON.stringify(t)}`);
      }
    }
  }

  // A long plain word is capped the same way.
  const long = normalizeQuery("a".repeat(500));
  assert.equal(long.terms[0].length, NORMALIZE_LIMITS.maxTermChars);
});

test("containsToken matches whole words only, and never matches an empty token", () => {
  assert.equal(containsToken("memory search", "memory"), true);
  assert.equal(containsToken("memory search", "search"), true);
  assert.equal(containsToken("memorysearch", "memory"), false, "substrings must not match");
  assert.equal(containsToken("naïve café", "café"), true);
  assert.equal(containsToken("ПАМЯТЬ поиск", "память"), true);
  assert.equal(containsToken("anything", ""), false);
  assert.equal(containsToken("", "anything"), false);
  assert.equal(containsToken(undefined as unknown as string, "x"), false);
});
