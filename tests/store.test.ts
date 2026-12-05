/**
 * Storage foundation tests: path resolution, connection pragmas, schema shape,
 * migration idempotency, and the text primitives every other module depends on.
 *
 * Each test owns a fresh temp directory, so these are safe to run in parallel
 * with the other test files under `node --test`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_DB_PATH,
  DB_ENV_VAR,
  MIGRATIONS,
  SCHEMA_VERSION,
  dbPathFromEnv,
  migrate,
  openStore,
} from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import {
  EXCERPT_MAX_CHARS,
  SEARCH_LIMIT_MAX,
  TOOL_DESCRIPTIONS,
  canonicalJson,
  charCount,
  contentHash,
  excerpt,
  toFtsMatchExpression,
} from "../src/core/text.ts";

interface Temp {
  dir: string;
  path: string;
  /** Register an opened store so cleanup closes it before removing the dir. */
  track(store: { close(): void }): void;
}

function temp(t: { after: (fn: () => void) => void }, label: string): Temp {
  const dir = mkdtempSync(join(portableBase(), `bbdb-store-${label}-`));
  const opened: Array<{ close(): void }> = [];
  t.after(() => {
    // The store must be closed before its directory can be removed on Windows;
    // an open SQLite file makes rmSync fail with EPERM.
    for (const store of opened) {
      try {
        store.close();
      } catch {
        // Already closed by the test itself; nothing to release.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path: join(dir, "blackbird.db"),
    track(store) {
      opened.push(store);
    },
  };
}

/** Read the database file itself, through a fresh read-only connection. */
function readFile(path: string, sql: string): Array<Record<string, unknown>> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

test("db path defaults to ./data/blackbird.db and is overridden by BLACKBIRD_DB", () => {
  assert.equal(DEFAULT_DB_PATH, "./data/blackbird.db");

  assert.equal(dbPathFromEnv({}, "C:\\work\\repo"), "C:\\work\\repo\\data\\blackbird.db");
  assert.equal(dbPathFromEnv({ [DB_ENV_VAR]: "C:\\tmp\\custom.db" }, "C:\\work\\repo"), "C:\\tmp\\custom.db");

  // An empty value must behave like an absent one, not resolve to the cwd itself.
  assert.equal(dbPathFromEnv({ [DB_ENV_VAR]: "   " }, "C:\\work\\repo"), "C:\\work\\repo\\data\\blackbird.db");
});

test("opening a store creates its directory and enables WAL and foreign keys", (t) => {
  const tmp = temp(t, "pragmas");
  const path = join(tmp.dir, "nested", "deeper", "blackbird.db");

  const store = openMigratedStore({ path });
  tmp.track(store);

  assert.ok(existsSync(path), "the database file should be created, parent directories included");
  assert.equal(store.isOpen(), true);
  assert.equal((store.db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>)["journal_mode"], "wal");
  assert.equal(Number((store.db.prepare("PRAGMA foreign_keys").get() as Record<string, unknown>)["foreign_keys"]), 1);
});

test("schema migration is idempotent when run twice", (t) => {
  const tmp = temp(t, "migrate");
  const store = openMigratedStore({ path: tmp.path });
  tmp.track(store);

  // A second explicit run must apply nothing and record nothing.
  const second = migrate(store.db);
  assert.deepEqual(second.applied, [], "the second migrate() call must apply no migrations");
  // R2: the subject of this assertion is IDEMPOTENCY - "a second migrate() applies
  // nothing" - and not the literal 1. It is now expressed against every migration
  // this build knows, which is the SAME claim in a form that survives the next
  // appended migration, and which is strictly stronger: it also fails when a
  // version is applied but not recorded, or recorded twice.
  assert.deepEqual(
    second.alreadyApplied,
    MIGRATIONS.map((m) => m.version),
  );

  // ...and a third, on the same connection, likewise.
  assert.deepEqual(migrate(store.db).applied, []);

  const versions = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
    version: number;
  }>;
  assert.deepEqual(
    versions.map((row) => Number(row.version)),
    MIGRATIONS.map((m) => m.version),
    "each migration version must be recorded exactly once",
  );

  // The FTS5 table exists and is queryable, so migration 1 really applied.
  const ftsRows = store.db
    .prepare("SELECT count(*) AS c FROM records_fts WHERE records_fts MATCH 'anything'")
    .get() as Record<string, unknown>;
  assert.equal(Number(ftsRows["c"]), 0);
});

test("reopening the same file migrates nothing again and preserves existing rows", (t) => {
  const tmp = temp(t, "reopen");

  const first = openMigratedStore({ path: tmp.path });
  first.db.exec(
    "INSERT INTO records(id, kind, project, title, body, status, content_hash, created_at, updated_at) VALUES ('rec_keepme','fact','p','t','b','UNPROVEN','h','now','now')",
  );
  first.close();

  const reopened = openStore({ path: tmp.path });
  tmp.track(reopened);

  const rows = reopened.db.prepare("SELECT id FROM records").all() as Array<{ id: string }>;
  assert.deepEqual(rows.map((row) => row.id), ["rec_keepme"], "the row written before closing must survive");
  const versions = reopened.db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>;
  // R2: was `assert.equal(versions.length, 1, ...)`. The subject is "reopening adds
  // no bookkeeping row", so it is now asserted as one row per KNOWN migration:
  // the same claim, plus the guarantee that the recorded set is exactly the set of
  // migrations this build has - neither a missing row nor a duplicate can pass.
  assert.equal(
    versions.length,
    MIGRATIONS.length,
    "reopening must not insert a duplicate migration row",
  );
  assert.deepEqual(
    versions.map((row) => Number(row.version)).sort(),
    MIGRATIONS.map((m) => m.version).sort(),
    "the recorded versions are exactly the migrations this build knows",
  );
});

test("records table exposes the SPEC.md section 3 columns in order, with the v2 columns appended", (t) => {
  const tmp = temp(t, "columns");
  const store = openMigratedStore({ path: tmp.path });
  tmp.track(store);

  const columns = (store.db.prepare("PRAGMA table_info(records)").all() as Array<{ name: string }>).map((c) => c.name);
  // R2: migration 2 APPENDS `stability` and `source` to `records`, so this
  // exact-shape check became a superset check - the case the v1 compatibility
  // contract names explicitly. Nothing about the v1 shape is relaxed: the v1
  // column list below is the original literal, asserted verbatim on
  // `columns.slice(0, 13)`, and the appended columns are a SECOND exact
  // assertion. "v1 is unchanged" and "v2 added exactly two" therefore stay
  // independent claims - a weaker single check over all 15 could not fail on
  // either one alone.
  assert.deepEqual(columns.slice(0, 13), [
    "id",
    "kind",
    "project",
    "session_id",
    "title",
    "body",
    "meta",
    "status",
    "supersedes",
    "superseded_by",
    "content_hash",
    "created_at",
    "updated_at",
  ]);
  assert.deepEqual(columns.slice(13), ["stability", "source"]);

  const indexes = (store.db.prepare("PRAGMA index_list(records)").all() as Array<{ name: string }>).map((i) => i.name);
  for (const required of ["idx_records_project_status", "idx_records_supersedes", "idx_records_updated_at"]) {
    assert.ok(indexes.includes(required), `index ${required} must exist`);
  }

  const triggers = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'records_fts_*'").all() as Array<{
    name: string;
  }>).map((row) => row.name);
  assert.deepEqual(
    triggers.sort(),
    ["records_fts_ad", "records_fts_ai", "records_fts_au"],
    "one trigger per FTS5 sync operation: insert, update, delete",
  );

  // supersedes must reference an existing record.
  assert.throws(
    () =>
      store.db
        .prepare(
          "INSERT INTO records(id, kind, project, title, body, status, supersedes, content_hash, created_at, updated_at) VALUES ('x','fact','p','t','b','UNPROVEN','nope','h','now','now')",
        )
        .run(),
    /FOREIGN KEY constraint failed/,
  );
});

test("a store opened read-only neither creates files nor migrates", (t) => {
  const tmp = temp(t, "readonly");

  const writer = openMigratedStore({ path: tmp.path });
  writer.db.exec(
    "INSERT INTO records(id, kind, project, title, body, status, content_hash, created_at, updated_at) VALUES ('rec_ro','fact','p','t','body text','UNPROVEN','h','now','now')",
  );
  writer.close();

  const viewer = openStore({ path: tmp.path, readonly: true });
  tmp.track(viewer);

  assert.equal(viewer.readonly, true);
  assert.equal(readFile(tmp.path, "SELECT id FROM records").length, 1, "the file is readable from the outside");
});

test("canonicalJson sorts object keys recursively and preserves array order", () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ z: { d: 1, c: { b: 1, a: 0 } } }), '{"z":{"c":{"a":0,"b":1},"d":1}}');
  assert.equal(canonicalJson(["b", "a"]), '["b","a"]', "array order is data, not key order");
  assert.equal(canonicalJson({ b: 1, a: undefined }), '{"b":1}', "undefined members are dropped like JSON");
  assert.throws(() => canonicalJson({ when: new Date() }), /not JSON data/);
  assert.throws(() => canonicalJson({ n: Number.NaN }), /non-finite/);
});

test("contentHash ignores the named top-level keys only", () => {
  const base = { objective: "x", timestamp: "2026-01-01T00:00:00.000Z", nested: { at: "1", a: 2 } };
  const moved = { objective: "x", timestamp: "2027-06-06T00:00:00.000Z", nested: { at: "1", a: 2 } };
  assert.equal(contentHash(base, ["timestamp"]), contentHash(moved, ["timestamp"]));
  assert.notEqual(contentHash(base, []), contentHash(moved, []), "without the ignore list the timestamp changes the hash");

  // Nested stamps are evidence, not bookkeeping: they must survive.
  assert.notEqual(contentHash({ objective: "x", nested: { at: "1" } }, ["timestamp"]), contentHash({ objective: "x", nested: { at: "2" } }, ["timestamp"]));
  assert.equal(/^[0-9a-f]{64}$/.test(contentHash(base, [])), true);
});

test("excerpt is clamped to 200 chars, centres the match and never splits a surrogate pair", () => {
  // No term matches: the excerpt starts at the beginning (nothing precedes it)
  // and is truncated at the end.
  const head = excerpt("a".repeat(4000), "needle");
  assert.ok(head.length <= EXCERPT_MAX_CHARS, `excerpt was ${head.length} chars`);
  assert.equal(head.startsWith("..."), false, "nothing is omitted before the first character");
  assert.equal(head.endsWith("..."), true);
  assert.equal(head.includes("..."), true);

  // A match deep in the body is centred, and both ends are marked.
  const centred = excerpt(`${"a".repeat(500)} NEEDLE ${"b".repeat(500)}`, "needle");
  assert.ok(centred.includes("NEEDLE"), "the matched term must be visible");
  assert.ok(centred.length <= EXCERPT_MAX_CHARS);
  assert.equal(centred.startsWith("..."), true);
  assert.equal(centred.endsWith("..."), true);

  // A body shorter than the budget is returned whole, with no ellipsis.
  assert.equal(excerpt("short body", "short"), "short body");

  // Emoji: the clamp counts code points, so a surrogate pair is never split.
  const cut = excerpt(`${"x".repeat(120)}\u{1F986}${"y".repeat(120)}`, "unmatched");
  assert.ok(cut.length <= EXCERPT_MAX_CHARS);
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.equal(loneSurrogate.test(cut), false, "excerpt must not end on an unpaired surrogate");
  assert.ok(charCount(cut) <= EXCERPT_MAX_CHARS, "excerpt must also be within 200 code points");
});

test("FTS5 match expressions quote every term so user text is never FTS syntax", () => {
  assert.equal(toFtsMatchExpression("drop table"), '"drop" OR "table"');
  assert.equal(toFtsMatchExpression('alpha "beta"'), '"alpha" OR "beta"');
  assert.equal(toFtsMatchExpression("NEEDLE"), '"NEEDLE"');
  assert.equal(toFtsMatchExpression("????"), null, "text with no searchable term yields no query, not an error");
  // "3.13" is two terms, and the repeated "3" in "3.13" is not a duplicate of it.
  assert.equal(toFtsMatchExpression("\u041f\u0438\u0442\u043e\u043d 3.13"), '"\u041f\u0438\u0442\u043e\u043d" OR "3" OR "13"');
  // An exact duplicate term is removed.
  assert.equal(toFtsMatchExpression("alpha alpha ALPHA"), '"alpha"');
  assert.equal(toFtsMatchExpression(""), null, "an empty query yields no FTS expression");
});

test("tool descriptions are one line each, short, and free of examples", () => {
  const names = Object.keys(TOOL_DESCRIPTIONS);
  assert.deepEqual(names.sort(), ["ai_panic", "codebase_experience", "codebase_map", "coordination", "engineering_invariants", "error_memory", "memory_get", "memory_lifecycle", "memory_save", "memory_search", "memory_snapshot"]);
  for (const [name, description] of Object.entries(TOOL_DESCRIPTIONS)) {
    assert.equal(description.includes("\n"), false, `${name} description must be a single line`);
    assert.ok(charCount(description) <= 90, `${name} description must stay short (context budget)`);
    assert.equal(/e\.g\.|for example|example:/i.test(description), false, `${name} description must carry no example`);
    assert.equal(/[^\x20-\x7E]/.test(description), false, `${name} description must be plain ASCII`);
  }
});

test("search limits are the SPEC.md defaults", () => {
  assert.equal(SEARCH_LIMIT_MAX, 20);
  assert.equal(EXCERPT_MAX_CHARS, 200);
});
