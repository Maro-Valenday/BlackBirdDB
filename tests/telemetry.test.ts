/**
 * Secret-safe search telemetry (TASK.md 20, 21, 25, 27 "no accidental
 * query/credential telemetry leakage").
 *
 * Scope of this file: `src/core/telemetry.ts` only. No pre-existing file is
 * modified by it, and the live `data/blackbird.db` is never opened: every test
 * uses its own throwaway file under portableBase().
 *
 * The security test is deliberately ADVERSARIAL and it carries its own negative
 * control, because the failure mode of a redactor is not "it missed a secret" -
 * it is "it redacts everything", which looks like a pass and destroys the
 * feature. So the same test asserts both directions:
 *
 *   - every planted secret is ABSENT from every column of every telemetry row;
 *   - a set of strings that LOOK suspicious but are not secrets SURVIVE byte for
 *     byte. A redactor that mangles those is a FAIL, not a safe default.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { withTransaction, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { retrieve } from "../src/core/retrieval.ts";
import {
  NO_HIT_CODES,
  NO_HIT_REASONS,
  QUERY_PREVIEW_MAX_CHARS,
  REDACTED,
  recordSearch,
  sanitizeQueryForTelemetry,
  trimTelemetry,
} from "../src/core/telemetry.ts";

/* -------------------------------------------------------------------------- */
/* fixture                                                                    */
/* -------------------------------------------------------------------------- */

interface Fixture {
  db: DatabaseSync;
  store: Store;
  rows(): Array<Record<string, unknown>>;
  count(): number;
  cleanup(): void;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): Fixture {
  const dir = mkdtempSync(join(portableBase(), `bbdb-telemetry-${label}-`));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  const api: Fixture = {
    db: store.db,
    store,
    rows() {
      return store.db.prepare("SELECT * FROM search_telemetry ORDER BY id").all() as Array<Record<string, unknown>>;
    },
    count() {
      return Number((store.db.prepare("SELECT count(*) AS c FROM search_telemetry").get() as { c: number }).c);
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => api.cleanup());
  return api;
}

const ENV_ON: Record<string, string | undefined> = { BLACKBIRD_TELEMETRY: "on" };
const ENV_OFF: Record<string, string | undefined> = { BLACKBIRD_TELEMETRY: "off" };
const ENV_ABSENT: Record<string, string | undefined> = {};

/** One well-formed telemetry row. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: "2026-10-04T00:00:00.000Z",
    project: "demo",
    scope: "project",
    query: "wal checkpoint",
    candidate_count: 12,
    returned_count: 5,
    pool_size: 40,
    latency_ms: 1.25,
    top_relevance: "high",
    no_hit_reason: null,
    no_hit_code: null,
    ...overrides,
  };
}

/* ========================================================================== */
/* the closed vocabularies                                                    */
/* ========================================================================== */

test("telemetry: NO_HIT_REASONS and NO_HIT_CODES are the closed vocabularies, in the contract's order", () => {
  assert.deepEqual(NO_HIT_REASONS, [
    "EMPTY_DATABASE",
    "WRONG_SCOPE",
    "NO_LEXICAL_MATCH",
    "FILTERED_SUPERSEDED",
    "BELOW_THRESHOLD",
  ]);
  assert.deepEqual(NO_HIT_CODES, ["NO_MATCH_IN_PROJECT", "NO_MATCH_IN_GLOBAL", "NO_CURRENT_MATCH"]);
});

/* ========================================================================== */
/* SECURITY - the mandatory adversarial test                                   */
/* ========================================================================== */

/**
 * Every credential planted below, in the SHAPE a caller would actually write it,
 * plus the distinctive substring that must never survive.
 *
 * `fragment` is what goes into the query; `secret` is what must be absent from
 * every column afterwards. An earlier draft of this file joined a human label to
 * the value with `=`, producing shapes like `password kv=hunter2` - which is not
 * a credential at all, because there is no `=` after the key. A redactor is not
 * required to see through that, and a test that demands it measures the fixture
 * rather than the redactor. Each fragment below is therefore either a real
 * `key=value` / `key: value` / header form, or a token whose PREFIX identifies it
 * with no key in front.
 */
const PLANTED_SECRETS: Array<{ label: string; fragment: string; secret: string }> = [
  { label: "password kv", fragment: "password=hunter2-plaintext", secret: "hunter2-plaintext" },
  { label: "PASSWORD upper", fragment: "PASSWORD=UPPER-SECRET-VALUE", secret: "UPPER-SECRET-VALUE" },
  { label: "passwd alias", fragment: "passwd=passwd-value-9f2", secret: "passwd-value-9f2" },
  { label: "secret kv", fragment: "secret=s3cr3t-value", secret: "s3cr3t-value" },
  { label: "token kv", fragment: "token=tok-abcdef-123456", secret: "tok-abcdef-123456" },
  { label: "api_key underscore", fragment: "api_key=ak-live-000111222333", secret: "ak-live-000111222333" },
  { label: "api-key dashed", fragment: "api-key=akd-live-444555666777", secret: "akd-live-444555666777" },
  { label: "apikey joined", fragment: "apikey=akj-live-888999000111", secret: "akj-live-888999000111" },
  { label: "authorization kv", fragment: "authorization=Basic-dXNlcjpwYXNz", secret: "Basic-dXNlcjpwYXNz" },
  { label: "client_secret", fragment: "client_secret=cs-live-abcd1234", secret: "cs-live-abcd1234" },
  { label: "private_key kv", fragment: "private_key=pk-live-deadbeef01", secret: "pk-live-deadbeef01" },
  { label: "privatekey joined", fragment: "privatekey=pkj-live-cafebabe02", secret: "pkj-live-cafebabe02" },
  {
    label: "bearer inside a header",
    fragment: "authorization: Bearer bearer-token-value-aaaaabbbbccccdddd",
    secret: "bearer-token-value-aaaaabbbbccccdddd",
  },
  { label: "bare Bearer header", fragment: "Bearer ZZZZYYYYXXXXWWWWVVVV", secret: "ZZZZYYYYXXXXWWWWVVVV" },
  {
    label: "JWT triple",
    fragment: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    secret: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  },
  { label: "AWS access key id", fragment: "AKIAIOSFODNN7EXAMPLE", secret: "AKIAIOSFODNN7EXAMPLE" },
  { label: "AWS temporary key id", fragment: "ASIAIOSFODNN7EXAMPLE", secret: "ASIAIOSFODNN7EXAMPLE" },
  { label: "GitHub PAT", fragment: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", secret: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
  { label: "GitHub OAuth token", fragment: "gho_abcdefghijklmnopqrstuvwxyz0123456789", secret: "gho_abcdefghijklmnopqrstuvwxyz0123456789" },
  { label: "GitHub user token", fragment: "ghu_abcdefghijklmnopqrstuvwxyz0123456789", secret: "ghu_abcdefghijklmnopqrstuvwxyz0123456789" },
  { label: "GitHub server token", fragment: "ghs_abcdefghijklmnopqrstuvwxyz0123456789", secret: "ghs_abcdefghijklmnopqrstuvwxyz0123456789" },
  { label: "GitHub refresh token", fragment: "ghr_abcdefghijklmnopqrstuvwxyz0123456789", secret: "ghr_abcdefghijklmnopqrstuvwxyz0123456789" },
  { label: "Slack bot token", fragment: "xoxb-123456789012-abcdefghijklmnop", secret: "xoxb-123456789012-abcdefghijklmnop" },
  { label: "Slack user token", fragment: "xoxp-123456789012-abcdefghijklmnop", secret: "xoxp-123456789012-abcdefghijklmnop" },
  { label: "Slack app token", fragment: "xoxa-123456789012-abcdefghijklmnop", secret: "xoxa-123456789012-abcdefghijklmnop" },
  {
    label: "PEM private key block",
    fragment:
      "-----BEGIN RSA PRIVATE KEY-----\n" +
      "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n" +
      "-----END RSA PRIVATE KEY-----",
    secret: "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu",
  },
];
/**
 * NEGATIVE CONTROL: strings that look suspicious and are NOT secrets. Each must
 * survive byte for byte. If any of these is rewritten, the redactor is mangling
 * ordinary queries and the feature is worse than useless.
 */
const NEGATIVE_CONTROL: string[] = [
  "the password reset flow sends an email",
  "token bucket rate limiter notes",
  "the bearer walked through the gate",
  "bearer bond market analysis",
  "api-key rotation policy for this service",
  "secret santa gift exchange plan",
  "private key escrow procedure is documented",
  "authorization header parsing rules",
  "aGVsbG8.d29ybGQ.bm90anNvbg", // three dot-separated base64url segments whose head is NOT a JWT header
  "1.2.3",
  "v10.20.30",
  "client_secret rotation is quarterly",
  "sqltextliteral renders quotes",
];

test("SECURITY: no planted secret appears in ANY column of ANY telemetry row, and the negative control survives", (t) => {
  const fx = fixture(t, "security");

  // The secret sits EARLY in a long query, so a naive "first N chars" preview
  // would have kept it. Everything after it is ordinary text.
  const query = [
    ...PLANTED_SECRETS.map((s) => s.fragment),
    "and then a long ordinary tail about wal checkpoints that runs past any preview budget",
    "repeated tail text repeated tail text repeated tail text repeated tail text",
  ].join(" | ");

  recordSearch(fx.db, entry({ query }) as never, ENV_ON);

  const rows = fx.rows();
  assert.equal(rows.length, 1, "the row must exist: a redactor that writes nothing would pass this test vacuously");

  // 1. The raw query must not be recoverable from ANY column of ANY row.
  const haystack = rows
    .flatMap((row) => Object.entries(row).map(([column, value]) => `${column}=${String(value)}`))
    .join("\n");

  for (const planted of PLANTED_SECRETS) {
    assert.ok(
      !haystack.includes(planted.secret),
      `LEAK: the ${planted.label} secret survived into search_telemetry: ${planted.secret}`,
    );
    assert.ok(
      !haystack.includes(planted.fragment),
      `LEAK: the ${planted.label} fragment survived WHOLE, key and value: ${JSON.stringify(planted.fragment)}`,
    );
  }
  assert.ok(!haystack.includes(query), "the raw query must not be stored anywhere");

  // 2. Every secret must be GONE, not merely shortened - redaction, not truncation.
  const preview = String(rows[0]!["query_preview"]);
  for (const planted of PLANTED_SECRETS) {
    assert.ok(!preview.includes(planted.secret), `LEAK in query_preview: ${planted.label}`);
  }
  // The secrets sit EARLY, so a naive "first N chars" preview would have kept
  // them: the redaction must be a separate, earlier step than the truncation.
  assert.ok(preview.includes(REDACTED), "the redaction marker must be present: something was redacted");

  // 3. The key is kept, the value is replaced.
  assert.ok(/password/i.test(preview), "the KEY must be preserved so the row stays diagnosable");
  assert.ok(preview.includes(REDACTED));

  // 4. The hash is a sha256 hex digest of the RAW query, and is not the query.
  const hash = String(rows[0]!["query_hash"]);
  assert.match(hash, /^[0-9a-f]{64}$/, "query_hash must be a sha256 hex digest");
  assert.notEqual(hash, query);
  assert.notEqual(hash, preview);

  // 5. NEGATIVE CONTROL: nothing that merely looks suspicious was mangled.
  for (const innocent of NEGATIVE_CONTROL) {
    const sanitized = sanitizeQueryForTelemetry(innocent);
    assert.equal(
      sanitized.preview,
      innocent,
      `OVER-REDACTION: an ordinary query was rewritten: ${JSON.stringify(innocent)} -> ${JSON.stringify(sanitized.preview)}`,
    );
  }
  // 5b. And when the innocent text is embedded in a bigger query, it still survives.
  const mixed = `how do I fix ${NEGATIVE_CONTROL[0]} and ${NEGATIVE_CONTROL[4]} together`;
  const mixedSanitized = sanitizeQueryForTelemetry(mixed);
  assert.ok(mixedSanitized.preview.includes("password reset flow"));
  assert.ok(mixedSanitized.preview.includes("api-key rotation policy"));
  assert.ok(!mixedSanitized.preview.includes(REDACTED), "nothing in this query is a credential, so nothing may be redacted");
});

test("SECURITY: a query made ONLY of a secret still yields a useful, diagnosable preview", () => {
  const out = sanitizeQueryForTelemetry("password=hunter2-plaintext");
  assert.equal(out.hash.length, 64);
  assert.ok(!out.preview.includes("hunter2-plaintext"));
  assert.ok(out.preview.includes(REDACTED));
  assert.ok(out.preview.toLowerCase().includes("password"));
});

test("SECURITY: sanitizeQueryForTelemetry is deterministic and hashes the RAW query, not the preview", () => {
  const raw = "password=hunter2-plaintext and wal";
  const a = sanitizeQueryForTelemetry(raw);
  const b = sanitizeQueryForTelemetry(raw);
  assert.deepEqual(a, b, "the same input must produce the same output");
  assert.notEqual(a.hash, sanitizeQueryForTelemetry("password=other").hash, "a different query must hash differently");
  // Known-value check: sha256("abc").
  assert.equal(sanitizeQueryForTelemetry("abc").hash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("SECURITY: the preview is hard-truncated on CODE POINTS, and never cuts a surrogate pair", () => {
  const long = "wal checkpoint ".repeat(200);
  const out = sanitizeQueryForTelemetry(long);
  assert.ok(out.preview.length <= QUERY_PREVIEW_MAX_CHARS, `preview was ${out.preview.length} chars`);
  assert.equal(Array.from(out.preview).length, out.preview.length, "the preview must not contain a lone surrogate");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out.preview), "no unpaired high surrogate");

  const emoji = "\u{1F600}".repeat(400);
  const emojiOut = sanitizeQueryForTelemetry(emoji);
  assert.ok(Array.from(emojiOut.preview).length <= QUERY_PREVIEW_MAX_CHARS);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiOut.preview));
});

test("SECURITY: redaction is CASE INSENSITIVE for every key spelling", () => {
  for (const spelling of [
    "password",
    "PASSWORD",
    "PassWord",
    "passwd",
    "PASSWD",
    "secret",
    "SeCrEt",
    "token",
    "ToKeN",
    "api_key",
    "API_KEY",
    "Api-Key",
    "apikey",
    "APIKEY",
    "authorization",
    "Authorization",
    "bearer",
    "BEARER",
    "private_key",
    "PRIVATE_KEY",
    "privatekey",
    "PrivateKey",
    "client_secret",
    "CLIENT_SECRET",
  ]) {
    const out = sanitizeQueryForTelemetry(`${spelling}=the-value-000111222333`);
    assert.ok(!out.preview.includes("the-value-000111222333"), `the spelling ${spelling} was NOT redacted`);
    assert.ok(out.preview.includes(REDACTED), `the spelling ${spelling} produced no marker`);
  }
});

test("SECURITY: redaction copes with the separators and quoting a caller actually uses", () => {
  const cases = [
    "password: hunter2",
    "password=hunter2",
    "password :hunter2",
    "password\t=\hunter2",
    "password = hunter2",
    'password: "hunter2 with spaces"',
    "password: 'hunter2'",
    "authorization: Bearer abcdefghijklmnop",
    "authorization=Bearer abcdefghijklmnop",
    "proxy-authorization: Basic dXNlcjpwYXNzd29yZA==",
  ];
  for (const input of cases) {
    const out = sanitizeQueryForTelemetry(input);
    assert.ok(!out.preview.includes("hunter2"), `LEAK from ${JSON.stringify(input)}: ${out.preview}`);
    assert.ok(!out.preview.includes("abcdefghijklmnop"), `LEAK from ${JSON.stringify(input)}: ${out.preview}`);
    assert.ok(!out.preview.includes("dXNlcjpwYXNzd29yZA"), `LEAK from ${JSON.stringify(input)}: ${out.preview}`);
  }
});

/* ========================================================================== */
/* the stored row                                                              */
/* ========================================================================== */

test("telemetry: one row per search, carrying the counts, the latency and the no-hit reason", (t) => {
  const fx = fixture(t, "one-row");

  recordSearch(fx.db, entry() as never, ENV_ON);
  assert.equal(fx.count(), 1);

  const row = fx.rows()[0]!;
  assert.equal(row["project"], "demo");
  assert.equal(row["scope"], "project");
  assert.equal(row["candidate_count"], 12);
  assert.equal(row["returned_count"], 5);
  assert.equal(row["pool_size"], 40);
  assert.equal(row["latency_ms"], 1.25);
  assert.equal(row["top_relevance"], "high");
  assert.equal(row["at"], "2026-10-04T00:00:00.000Z");

  recordSearch(
    fx.db,
    entry({ scope: "global", returned_count: 0, top_relevance: null, no_hit_reason: "WRONG_SCOPE", no_hit_code: "NO_MATCH_IN_GLOBAL" }) as never,
    ENV_ON,
  );
  assert.equal(fx.count(), 2);
  const second = fx.rows()[1]!;
  assert.equal(second["no_hit_reason"], "WRONG_SCOPE");
  assert.equal(second["no_hit_code"], "NO_MATCH_IN_GLOBAL");
  assert.equal(second["returned_count"], 0);
  assert.equal(second["top_relevance"], null);
});

test("telemetry: the no_hit_reason written is the one retrieval reported", (t) => {
  const fx = fixture(t, "reason-roundtrip");
  fx.db
    .prepare(
      `INSERT INTO records (id, kind, project, session_id, title, body, meta, status, supersedes,
         superseded_by, content_hash, created_at, updated_at, stability, source)
       VALUES ('rec_r1', 'fact', 'demo', NULL, 'wal note', 'wal filler', '{}', 'UNPROVEN',
               NULL, NULL, 'h1', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'normal', NULL)`,
    )
    .run();

  const result = retrieve(fx.db, { query: "zzzznothinghere", project: "demo", limit: 20, now: "2026-10-04T00:00:00.000Z" });
  assert.equal(result.hits.length, 0);

  recordSearch(
    fx.db,
    entry({
      query: "zzzznothinghere",
      candidate_count: result.diagnostics.candidate_count,
      returned_count: result.diagnostics.returned_count,
      pool_size: result.diagnostics.pool_size,
      top_relevance: null,
      no_hit_reason: result.diagnostics.no_hit_reason,
      no_hit_code: result.diagnostics.no_hit_code,
    }) as never,
    ENV_ON,
  );

  const row = fx.rows()[0]!;
  assert.equal(row["no_hit_reason"], "NO_LEXICAL_MATCH");
  assert.equal(row["no_hit_code"], "NO_MATCH_IN_PROJECT");
  assert.equal(row["returned_count"], 0);
  assert.equal(row["candidate_count"], 0);
});

/* ========================================================================== */
/* the kill switch                                                             */
/* ========================================================================== */

test("telemetry: BLACKBIRD_TELEMETRY=off writes nothing", (t) => {
  const fx = fixture(t, "off");
  recordSearch(fx.db, entry() as never, ENV_OFF);
  recordSearch(fx.db, entry({ query: "another" }) as never, ENV_OFF);
  assert.equal(fx.count(), 0, "telemetry=off must leave the table empty");

  // CONTROL: the same call with the switch on DOES write, so "off wrote nothing"
  // is not just "this function never writes".
  recordSearch(fx.db, entry() as never, ENV_ON);
  assert.equal(fx.count(), 1);
});

test("telemetry: the kill switch is exact - only the literal string \"off\" disables it", (t) => {
  const fx = fixture(t, "off-exact");
  recordSearch(fx.db, entry() as never, { BLACKBIRD_TELEMETRY: "OFF" });
  assert.equal(fx.count(), 1, "OFF must not disable: only the documented lowercase value does");
  recordSearch(fx.db, entry() as never, { BLACKBIRD_TELEMETRY: "off " });
  assert.equal(fx.count(), 2, "a trailing space must not disable it");
  recordSearch(fx.db, entry() as never, { BLACKBIRD_TELEMETRY: "" });
  assert.equal(fx.count(), 3, "an empty value means unset, not off");
});

/* ========================================================================== */
/* a telemetry failure must never break a search                               */
/* ========================================================================== */

test("telemetry: a throwing telemetry insert does not break the search", (t) => {
  const fx = fixture(t, "throwing");
  // 150 non-matching rows: with the single matching row alone, the term is in
  // EVERY row of the table, SQLite clamps the non-positive idf to ~1e-6 and the
  // candidate's lexical score is 0.0000 - so the search would return nothing for
  // a reason that has nothing to do with the broken telemetry.
  withTransaction(fx.db, () => {
    for (let i = 0; i < 150; i++) {
      fx.db
        .prepare(
          `INSERT INTO records (id, kind, project, session_id, title, body, meta, status, supersedes,
             superseded_by, content_hash, created_at, updated_at, stability, source)
           VALUES (?, 'fact', 'demo', NULL, ?, ?, '{}', 'UNPROVEN', NULL, NULL, ?, ?, ?, 'normal', NULL)`,
        )
        .run(
          `rec_bg${i}`,
          `zebra row ${i}`,
          "zebra filler filler filler filler filler filler",
          `h${i}`,
          "2026-10-01T00:00:00.000Z",
          "2026-10-01T00:00:00.000Z",
        );
    }
  });
  fx.db
    .prepare(
      `INSERT INTO records (id, kind, project, session_id, title, body, meta, status, supersedes,
         superseded_by, content_hash, created_at, updated_at, stability, source)
       VALUES ('rec_s1', 'fact', 'demo', NULL, 'wal note', 'wal checkpoint filler filler',
               '{}', 'UNPROVEN', NULL, NULL, 'h1', '2026-10-01T00:00:00.000Z',
               '2026-10-01T00:00:00.000Z', 'normal', NULL)`,
    )
    .run();

  // CONTROL: telemetry works, so a later "it wrote nothing" cannot be mistaken
  // for "it never writes".
  recordSearch(fx.db, entry() as never, ENV_ON);
  assert.equal(fx.count(), 1, "control: the insert must work while the table exists");

  // Now make the insert impossible. `recordSearch` must swallow the failure.
  fx.db.exec("DROP TABLE search_telemetry");

  let threw = false;
  let hits = 0;
  try {
    const result = retrieve(fx.db, { query: "wal", project: "demo", limit: 20, now: "2026-10-04T00:00:00.000Z" });
    hits = result.hits.length;
    recordSearch(fx.db, entry({ query: "wal" }) as never, ENV_ON);
  } catch (error) {
    threw = true;
    assert.fail(`recordSearch must never throw: ${String(error)}`);
  }
  assert.equal(threw, false);
  assert.equal(hits, 1, "the search must still return its hits while telemetry is broken");

  // And the table is genuinely gone, so nothing could have been recorded.
  assert.throws(() => fx.db.prepare("SELECT * FROM search_telemetry").all());
});

test("telemetry: a telemetry write never leaves a transaction open or half-applied", (t) => {
  const fx = fixture(t, "txn");
  recordSearch(fx.db, entry() as never, ENV_ON);
  assert.equal(fx.count(), 1);
  // A write is auto-committed, so the handle is not left inside a transaction.
  fx.db.exec("BEGIN IMMEDIATE");
  fx.db.exec("COMMIT");
  recordSearch(fx.db, entry() as never, ENV_ON);
  assert.equal(fx.count(), 2);
});

/* ========================================================================== */
/* trimming                                                                    */
/* ========================================================================== */

test("telemetry: trimTelemetry keeps the newest N and returns how many it removed", (t) => {
  const fx = fixture(t, "trim");
  for (let i = 0; i < 12; i++) {
    recordSearch(fx.db, entry({ query: `query number ${i}` }) as never, ENV_ON);
  }
  assert.equal(fx.count(), 12);

  const removed = trimTelemetry(fx.db, 5);
  assert.equal(removed, 7, "12 - 5 = 7 rows removed");
  assert.equal(fx.count(), 5);

  const kept = fx.rows();
  assert.deepEqual(
    kept.map((r) => String(r["query_preview"])),
    ["query number 7", "query number 8", "query number 9", "query number 10", "query number 11"],
    "the NEWEST rows must be the ones kept, in order",
  );
});

test("telemetry: trimTelemetry on a table at or below the cap removes nothing", (t) => {
  const fx = fixture(t, "trim-noop");
  for (let i = 0; i < 3; i++) {
    recordSearch(fx.db, entry({ query: `q${i}` }) as never, ENV_ON);
  }
  assert.equal(trimTelemetry(fx.db, 3), 0);
  assert.equal(trimTelemetry(fx.db, 500), 0, "the default keep=500 must not touch 3 rows");
  assert.equal(fx.count(), 3);
});

test("telemetry: trimTelemetry defaults to keeping 500 rows", (t) => {
  const fx = fixture(t, "trim-default");
  fx.db.exec(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 503)
     INSERT INTO search_telemetry (at, project, scope, query_hash, query_preview, candidate_count,
       returned_count, pool_size, latency_ms, top_relevance, no_hit_reason, no_hit_code)
     SELECT '2026-10-04T00:00:00.000Z', 'demo', 'project', 'h', 'p', 1, 1, 40, 0.1, 'high', NULL, NULL FROM seq`,
  );
  assert.equal(fx.count(), 503);
  assert.equal(trimTelemetry(fx.db), 3, "503 - 500 = 3");
  assert.equal(fx.count(), 500);
});

/* ========================================================================== */
/* nothing is logged                                                           */
/* ========================================================================== */

test("telemetry: neither recordSearch nor trimTelemetry writes to stdout or stderr", (t) => {
  const fx = fixture(t, "silent");
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const seen: string[] = [];
  console.log = (...args: unknown[]) => seen.push(`log:${args.map(String).join(" ")}`);
  console.warn = (...args: unknown[]) => seen.push(`warn:${args.map(String).join(" ")}`);
  console.error = (...args: unknown[]) => seen.push(`error:${args.map(String).join(" ")}`);
  try {
    recordSearch(fx.db, entry({ query: "password=hunter2-plaintext" }) as never, ENV_ON);
    recordSearch(fx.db, entry() as never, ENV_OFF);
    trimTelemetry(fx.db, 1);
    // The order matters: trimTelemetry is a DELIBERATE maintenance call, so a
    // missing table is a real error it reports. Only recordSearch is contractually
    // total, so the dropped-table case below belongs to recordSearch alone.
    fx.db.exec("DROP TABLE search_telemetry");
    recordSearch(fx.db, entry() as never, ENV_ON);
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
  assert.deepEqual(seen, [], `telemetry must be silent; it emitted ${JSON.stringify(seen)}`);
});
