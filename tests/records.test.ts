/**
 * Record CRUD, proof rules, FTS5 sync and search-shape tests (SPEC.md §3, §5, §6, §7).
 *
 * Dedup and superseding are proven at the ROW LEVEL: the store is closed and
 * the database file is reopened read-only, so the assertion cannot be satisfied
 * by a return value that merely claims nothing was written.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BlackBirdError, openStore, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import {
  DIRECT_SAVE_KINDS,
  GLOBAL_PROJECT,
  SEARCH_SCOPES,
  deleteRecord,
  getRecord,
  saveRecord,
  searchRecords,
  updateRecord,
  type SearchScope,
} from "../src/core/records.ts";
import { EXCERPT_MAX_CHARS, TITLE_MAX_CHARS } from "../src/core/text.ts";

const EVIDENCE = "node --test: pass 12 fail 0";
const KIND = { evidence_kind: "test_run" } as const;

interface Fixture {
  dir: string;
  path: string;
  store: Store;
  /** Close the store and read the file itself through a fresh connection. */
  readFile(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  reopen(): void;
  cleanup(): void;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): Fixture {
  const base = portableBase();
  const dir = mkdtempSync(join(base, `bbdb-records-${label}-`));
  const path = join(dir, "blackbird.db");
  let store = openMigratedStore({ path });

  const api: Fixture = {
    dir,
    path,
    get store() {
      return store;
    },
    readFile(sql, ...params) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        db.close();
      }
    },
    reopen() {
      store.close();
      store = openStore({ path });
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => api.cleanup());
  return api;
}

function rowCount(fx: Fixture): number {
  return fx.readFile("SELECT count(*) AS c FROM records")[0]!.c as unknown as number;
}

/**
 * The fixture of the test currently running. node:test runs the tests in one
 * file sequentially, and each test assigns `fx` on its first line before using
 * it; `save` reads it so the call sites stay short.
 */
let fx: Fixture | undefined;

function save(overrides: Partial<Parameters<typeof saveRecord>[1]> = {}) {
  const store = fx!.store;
  return saveRecord(store.db, {
    title: "Python version",
    body: "The project pins Python 3.11 in .python-version",
    kind: "fact",
    project: "demo",
    ...overrides,
  } as Parameters<typeof saveRecord>[1]);
}

/**
 * Assert a refusal by its error CODE (what the MCP layer consumes) rather than
 * by prose, so a rewording of a message cannot silently stop being tested.
 */
function assertRejects(fn: () => unknown, code: string, messageMatch?: RegExp): BlackBirdError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BlackBirdError, `expected a BlackBirdError, got ${String(error)}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    if (messageMatch !== undefined) assert.match(error.message, messageMatch);
    return error;
  }
  throw new assert.AssertionError({ message: `expected the call to be rejected with ${code}, but it succeeded` });
}

test("saving a record defaults to UNPROVEN and never to PROVEN", (t) => {
  fx = fixture(t, "default-status");
  const result = save({});
  assert.equal(result.record.status, "UNPROVEN");
  assert.equal(result.deduplicated, false);
  assert.match(result.record.id, /^rec_[0-9a-f]{16}$/, "ids are 'rec_' + 16 hex per SPEC.md section 3");
  assert.match(result.record.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(
    result.record.created_at,
    result.record.updated_at,
    "one timestamp is generated per operation and reused for both columns",
  );

  // Even a save that carries evidence stays UNPROVEN unless PROVEN is asked for.
  assert.equal(save({ body: "different body", evidence: EVIDENCE, meta: KIND }).record.status, "UNPROVEN");
});

test("PROVEN without evidence is rejected by saveRecord and nothing is written", (t) => {
  fx = fixture(t, "proven-no-evidence");
  assert.throws(
    () => save({ status: "PROVEN", meta: KIND }),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal(error.code, "PROVEN_REJECTED");
      assert.match(error.message, /requires actual evidence/i);
      return true;
    },
  );
  assert.equal(rowCount(fx), 0, "a rejected save must leave the table empty");

  // Positive twin, on the very same fixture: the accepted call writes one row.
  const twin = save({ status: "PROVEN", evidence: EVIDENCE, meta: KIND });
  assert.equal(twin.record.status, "PROVEN");
  assert.equal(rowCount(fx), 1);
});

test("PROVEN with an allowed evidence_kind is accepted and its evidence is stored", (t) => {
  fx = fixture(t, "proven-accepted");
  const result = save({ status: "PROVEN", evidence: EVIDENCE, meta: KIND });
  assert.equal(result.record.status, "PROVEN");
  assert.equal(result.record.meta["evidence"], EVIDENCE);
  assert.equal(result.record.meta["evidence_kind"], "test_run");

  // The stored row is readable from the file, not just from the return value.
  const raw = fx.readFile("SELECT status, meta FROM records WHERE id = ?", result.record.id)[0]!;
  assert.equal(raw["status"], "PROVEN");
  assert.match(String(raw["meta"]), /test_run/);
});

test("retiring a PROVEN record requires an evidenced replacement, and the row state proves it", (t) => {
  fx = fixture(t, "proven-retirement");
  const prove = (body: string) => save({ body, status: "PROVEN", evidence: EVIDENCE, meta: KIND });

  // ALLOWED: an evidenced PROVEN replacement retires the older proof. Proven
  // knowledge is not immutable, so a better proof may replace it.
  const targetA = prove("The project pins Python 3.11 in .python-version");
  assert.equal(targetA.record.status, "PROVEN");
  const rowsAfterA = rowCount(fx);
  const better = save({
    body: "The project pins Python 3.13 in .python-version",
    status: "PROVEN",
    evidence: "node --test: pass 92 fail 0",
    meta: KIND,
    supersedes: targetA.record.id,
  });
  assert.equal(better.record.status, "PROVEN");
  assert.equal(better.superseded, targetA.record.id);
  fx.reopen();
  assert.equal(rowCount(fx), rowsAfterA + 1, "an allowed supersede writes exactly one row");
  const retired = getRecord(fx.store.db, targetA.record.id);
  assert.equal(retired?.status, "SUPERSEDED", "the older proof is retired in place, not deleted");
  assert.equal(retired?.superseded_by, better.record.id);
  const replacement = getRecord(fx.store.db, better.record.id);
  assert.equal(replacement?.status, "PROVEN", "the new row is retrievable");
  assert.equal(replacement?.supersedes, targetA.record.id);
  assert.equal(replacement?.superseded_by, null);
  assert.equal(replacement?.meta["evidence"], "node --test: pass 92 fail 0", "the new row carries its own evidence");

  // ALLOWED: the replacement's own status is NOT restricted, so an evidenced
  // BLOCKED claim is the honest way to park a contradiction over proven knowledge.
  const targetB = prove("The lockfile is resolved by npm ci");
  const parked = save({
    body: "npm ci may be replaced by pnpm",
    status: "BLOCKED",
    evidence: EVIDENCE,
    meta: KIND,
    supersedes: targetB.record.id,
  });
  assert.equal(parked.record.status, "BLOCKED");
  fx.reopen();
  assert.equal(getRecord(fx.store.db, targetB.record.id)?.status, "SUPERSEDED");
  assert.equal(getRecord(fx.store.db, parked.record.id)?.status, "BLOCKED");

  // REJECTED: a PROVEN replacement missing evidence, or missing its evidence
  // kind, is refused by name and leaves the store exactly as it was.
  const targetC = prove("The CI matrix covers windows-latest");
  const rowsBeforeC = rowCount(fx);
  assertRejects(
    () => save({ body: "the matrix also covers macos-14", status: "PROVEN", supersedes: targetC.record.id }),
    "PROVEN_REJECTED",
    /requires actual evidence/i,
  );
  assertRejects(
    () => save({ body: "the matrix also covers macos-14", status: "PROVEN", evidence: EVIDENCE, supersedes: targetC.record.id }),
    "PROVEN_REJECTED",
    /meta\.evidence_kind/,
  );
  fx.reopen();
  assert.equal(rowCount(fx), rowsBeforeC, "a rejected supersede writes no row");
  assert.equal(getRecord(fx.store.db, targetC.record.id)?.status, "PROVEN", "the target kept its status");
  assert.equal(getRecord(fx.store.db, targetC.record.id)?.superseded_by, null, "no supersede link was written");

  // The same refusal, reached through the supersede rule alone: BLOCKED and
  // UNPROVEN are legal statuses by themselves, so only the guard over a PROVEN
  // target can refuse them. The error CODE is left to the implementation; what
  // is pinned is that the call is refused and names the target it may not retire.
  const targetD = prove("Docker images are built on linux/amd64");
  const rowsBeforeD = rowCount(fx);
  for (const status of ["BLOCKED", "UNPROVEN"] as const) {
    assert.throws(
      () => save({ body: `images may be built on linux/arm64 too (${status})`, status, supersedes: targetD.record.id }),
      (error: unknown) => {
        assert.ok(error instanceof BlackBirdError, `expected a BlackBirdError, got ${String(error)}`);
        assert.match(error.message, /already PROVEN/);
        return true;
      },
    );
  }
  fx.reopen();
  assert.equal(rowCount(fx), rowsBeforeD, "a rejected supersede writes no row");
  assert.equal(getRecord(fx.store.db, targetD.record.id)?.status, "PROVEN", "the target kept its status");

  // Positive twin on the same fixture: over a NON-PROVEN target those very same
  // unevidenced calls are allowed, and they really do retire their target.
  const unproven = save({ body: "The project pins Python 3.11 in .python-version (draft)" });
  assert.equal(unproven.record.status, "UNPROVEN");
  const plain = save({ body: "The project pins Python 3.13 in .python-version (draft)", supersedes: unproven.record.id });
  assert.equal(plain.record.status, "UNPROVEN");
  assert.equal(plain.superseded, unproven.record.id);
  assert.equal(getRecord(fx.store.db, unproven.record.id)?.status, "SUPERSEDED");

  // ...and so is an evidenced PROVEN replacement, which is the same shape that
  // was refused over a PROVEN target.
  const otherUnproven = save({ body: "node is pinned to 22 (draft)" });
  const provenElsewhere = save({
    body: "node is pinned to 22",
    status: "PROVEN",
    evidence: EVIDENCE,
    meta: KIND,
    supersedes: otherUnproven.record.id,
  });
  assert.equal(provenElsewhere.record.status, "PROVEN");
  assert.equal(provenElsewhere.superseded, otherUnproven.record.id);
  assert.equal(getRecord(fx.store.db, otherUnproven.record.id)?.status, "SUPERSEDED");
});

test("a caller cannot set SUPERSEDED", (t) => {
  fx = fixture(t, "caller-superseded");
  assert.throws(
    () => save({ status: "SUPERSEDED" }),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal(error.code, "STATUS_SUPERSEDED_NOT_SETTABLE");
      return true;
    },
  );
  fx.reopen();
  assert.equal(rowCount(fx), 0, "no row is written for a refused status");

  // Direct UPDATE must not be a back door either: SUPERSEDED is written by the
  // supersede path, so the column is writable but the API refuses the request.
  // Positive twin: the supersede operation itself does set SUPERSEDED.
  const first = save({});
  const second = save({ body: "The project pins Python 3.13", supersedes: first.record.id });
  assert.equal(second.record.status, "UNPROVEN", "the new row keeps its own status");
  assert.equal(getRecord(fx.store.db, first.record.id)?.status, "SUPERSEDED");
});

test("superseding sets supersedes on the new row and superseded_by on the old one", (t) => {
  fx = fixture(t, "supersede-both-halves");
  const first = save({});
  const second = save({ body: "The project pins Python 3.13", supersedes: first.record.id });

  fx.reopen();
  const rows = fx.readFile("SELECT id, supersedes, superseded_by, status FROM records ORDER BY created_at, rowid");
  assert.equal(rows.length, 2);
  assert.deepEqual(
    { s: rows[0]!["supersedes"], b: rows[0]!["superseded_by"], st: rows[0]!["status"] },
    { s: null, b: second.record.id, st: "SUPERSEDED" },
  );
  assert.deepEqual(
    { s: rows[1]!["supersedes"], b: rows[1]!["superseded_by"], st: rows[1]!["status"] },
    { s: first.record.id, b: null, st: "UNPROVEN" },
  );
});

test("superseding is atomic: a failure on the second statement rolls back the first", (t) => {
  fx = fixture(t, "atomic-supersede");
  const old = save({});

  // A trigger that makes the SECOND statement (marking the old row) fail, after
  // the INSERT of the new row has already succeeded.
  fx.store.db.exec(`
    CREATE TRIGGER boom BEFORE UPDATE ON records
    WHEN NEW.superseded_by IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'boom: marking the old row must fail'); END;
  `);

  assert.throws(() => save({ body: "The project pins Python 3.13", supersedes: old.record.id }), /boom/);

  fx.store.db.exec("DROP TRIGGER boom;");
  fx.reopen();

  const rows = fx.readFile("SELECT id, supersedes, superseded_by, status FROM records");
  assert.equal(rows.length, 1, "the new row must be rolled back with the failed update");
  assert.equal(rows[0]!["id"], old.record.id);
  assert.equal(rows[0]!["superseded_by"], null, "the old row must be untouched");
  assert.equal(rows[0]!["status"], "UNPROVEN");

  // Positive twin: with the fault removed, the identical call writes both halves.
  const retried = save({ body: "The project pins Python 3.13", supersedes: old.record.id });
  fx.reopen();
  const after = fx.readFile("SELECT id, supersedes, superseded_by, status FROM records ORDER BY rowid");
  assert.equal(after.length, 2);
  assert.equal(after[1]!["supersedes"], old.record.id);
  assert.equal(after[0]!["superseded_by"], retried.record.id);
});

test("FTS5 reflects updates and deletes", (t) => {
  fx = fixture(t, "fts-sync");
  const created = save({ title: "Quokka marker", body: "the OLDPHRASE token marks the release path" });

  const search = (q: string) => searchRecords(fx!.store.db, { query: q }).hits.map((h) => h.id);

  assert.deepEqual(search("OLDPHRASE"), [created.record.id], "insert put the body into the FTS index");

  updateRecord(fx.store.db, created.record.id, { body: "now the NEWPHRASE token marks the release path" });
  assert.deepEqual(search("OLDPHRASE"), [], "the OLD text must stop matching after an update");
  assert.deepEqual(search("NEWPHRASE"), [created.record.id], "the NEW text must match after an update");

  // The title is indexed too, and its old text stops matching on update.
  assert.deepEqual(search("Quokka"), [created.record.id]);
  updateRecord(fx.store.db, created.record.id, { title: "Wombat marker" });
  assert.deepEqual(search("Quokka"), [], "the old title must stop matching");
  assert.deepEqual(search("Wombat"), [created.record.id]);

  deleteRecord(fx.store.db, created.record.id);
  assert.deepEqual(search("NEWPHRASE"), [], "the body must stop matching after a delete");
  assert.deepEqual(search("Wombat"), [], "the title must stop matching after a delete");

  fx.reopen();
  assert.equal(rowCount(fx), 0);
});

test("search results contain no full body and excerpts are <= 200 chars", (t) => {
  fx = fixture(t, "no-body");
  const body = `ZEBRAFISH ${"padding ".repeat(600)}tail`;
  const created = save({ title: "Long record", body });
  assert.ok(
    body.length > 10 * EXCERPT_MAX_CHARS,
    `the fixture body (${body.length} chars) must be far larger than the excerpt limit`,
  );

  const { hits } = searchRecords(fx.store.db, { query: "zebrafish" });
  assert.equal(hits.length, 1);
  const hit = hits[0]!;

  assert.deepEqual(Object.keys(hit).sort(), [
    "excerpt",
    "id",
    "kind",
    "project",
    "status",
    "title",
    "updated_at",
  ]);
  assert.equal("body" in hit, false, "a search hit must never carry the body");
  // The excerpt is a window around the match, so part of the body is expected;
  // what must be impossible is the whole 4800-char body in a hit.
  assert.equal(JSON.stringify(hit).includes("tail"), false, "the far end of the body must not reach the hit");
  assert.ok(hit.excerpt.length < body.length / 10, `excerpt was ${hit.excerpt.length} of ${body.length} chars`);
  assert.equal(hit.id, created.record.id);
  assert.ok(hit.excerpt.length <= EXCERPT_MAX_CHARS, `excerpt was ${hit.excerpt.length} chars`);
  assert.ok(hit.excerpt.includes("ZEBRAFISH"), "the excerpt is centred on the match");

  // memory_get is the only way to read the whole record (SPEC.md section 6).
  assert.equal(getRecord(fx.store.db, created.record.id)?.body, body);
});

test("search never returns the whole history and reports truncation", (t) => {
  fx = fixture(t, "truncation");
  for (let i = 0; i < 8; i++) {
    save({ title: `Note ${i}`, body: `shared token number ${i} with padding to vary the text` });
  }
  const def = searchRecords(fx.store.db, { query: "shared" });
  assert.equal(def.hits.length, 5, "the default limit is 5");
  assert.equal(def.truncated, true, "truncated must be true when more matched than the limit");

  const capped = searchRecords(fx.store.db, { query: "shared", limit: 99 });
  assert.equal(capped.hits.length, 8);
  assert.equal(capped.truncated, false, "8 hits under a cap of 20 is the whole (small) history");

  const narrowed = searchRecords(fx.store.db, { query: "shared", limit: 2 });
  assert.equal(narrowed.hits.length, 2);
  assert.equal(narrowed.truncated, true);
});

test("search hides superseded rows by default and includes them on request", (t) => {
  fx = fixture(t, "superseded-search");
  const old = save({ body: "pythonversion token for the old pin" });
  const fresh = save({ body: "pythonversion token for the new pin", supersedes: old.record.id });

  const defaultHits = searchRecords(fx.store.db, { query: "pythonversion" }).hits;
  assert.deepEqual(defaultHits.map((h) => h.id), [fresh.record.id], "search returns the current state by default");

  const withHistory = searchRecords(fx.store.db, { query: "pythonversion", include_superseded: true }).hits;
  assert.equal(withHistory.length, 2, "include_superseded returns both records");
  assert.deepEqual(new Set(withHistory.map((h) => h.status)), new Set(["SUPERSEDED", "UNPROVEN"]));
});

test("search filters by project and kind, and rejects an empty query", (t) => {
  fx = fixture(t, "filters");
  save({ project: "alpha", kind: "fact", body: "sharedtoken in project alpha" });
  save({ project: "beta", kind: "decision", body: "sharedtoken in project beta" });

  assert.deepEqual(
    searchRecords(fx.store.db, { query: "sharedtoken", project: "alpha" }).hits.map((h) => h.project),
    ["alpha"],
  );
  assert.deepEqual(
    searchRecords(fx.store.db, { query: "sharedtoken", kind: "decision" }).hits.map((h) => h.kind),
    ["decision"],
  );
  assert.equal(searchRecords(fx.store.db, { query: "sharedtoken" }).hits.length, 2);

  // Refusals, and their accepted twins on the same fixture.
  assert.throws(() => searchRecords(fx.store.db, { query: "   " }), /query is required/);
  assert.equal(searchRecords(fx.store.db, { query: "????" }).hits.length, 0, "text with no terms is an empty result, not an error");
  assert.throws(() => searchRecords(fx.store.db, { query: "sharedtoken", kind: "nonsense" }), /unknown kind/);
  // FTS5 syntax in user text must not break the query.
  assert.equal(searchRecords(fx.store.db, { query: 'sharedtoken OR "unbalanced' }).hits.length, 2);
});

test("search limits are clamped, never refused, and the cap is 20", (t) => {
  fx = fixture(t, "limits");
  for (let i = 0; i < 25; i++) {
    save({ title: `Row ${i}`, body: `bulk token number ${i} with a little padding` });
  }
  const hits = (limit: number | undefined) => searchRecords(fx!.store.db, { query: "bulk", limit }).hits.length;

  assert.equal(hits(undefined), 5, "the default limit is 5");
  assert.equal(hits(0), 1, "a non-positive limit clamps up to 1");
  assert.equal(hits(-7), 1);
  assert.equal(hits(1.9), 1, "a fractional limit truncates");
  assert.equal(hits(20), 20);
  assert.equal(hits(1000), 20, "a limit above the cap is clamped to 20, never to the row count");
  assert.equal(searchRecords(fx.store.db, { query: "bulk", limit: 1000 }).truncated, true, "25 matched, 20 returned");

  // Positive twin for the refusal of a non-numeric limit.
  assertRejects(() => searchRecords(fx.store.db, { query: "bulk", limit: Number.NaN }), "LIMIT_INVALID");
  assertRejects(
    () => searchRecords(fx.store.db, { query: "bulk", limit: "five" as unknown as number }),
    "LIMIT_INVALID",
  );
  assert.equal(hits(5), 5, "a valid limit still works on the same fixture");
});

test("getRecord requires a non-empty id and returns null for an unknown one", (t) => {
  fx = fixture(t, "get");
  assertRejects(() => getRecord(fx.store.db, ""), "ID_REQUIRED");
  assertRejects(() => getRecord(fx.store.db, "   "), "ID_REQUIRED");
  // Positive twins.
  assert.equal(getRecord(fx.store.db, "rec_notthere"), null, "an unknown id is null, not an error");
  const created = save({});
  assert.equal(getRecord(fx.store.db, created.record.id)?.id, created.record.id);
});

test("identical saves do not write a second row (row count read from the file)", (t) => {
  fx = fixture(t, "dedup-records");
  const first = save({});
  fx.reopen();
  assert.equal(rowCount(fx), 1);

  const again = save({});
  fx.reopen();
  assert.equal(rowCount(fx), 1, "an identical save must not create a row");
  assert.equal(again.deduplicated, true);
  assert.equal(again.record.id, first.record.id, "the existing row is returned");
  assert.equal(again.record.updated_at, first.record.updated_at, "the stored row was not even touched");

  // Positive twin: any real change does write a second row.
  save({ body: "The project pins Python 3.13 in .python-version" });
  fx.reopen();
  assert.equal(rowCount(fx), 2);
});

test("invalid records are refused by field, and the boundary values are accepted", (t) => {
  fx = fixture(t, "validation");

  // title
  assertRejects(() => save({ title: "" }), "TITLE_REQUIRED");
  const atLimit = "t".repeat(TITLE_MAX_CHARS);
  assert.equal(save({ title: atLimit }).record.title.length, TITLE_MAX_CHARS, "a 120-char title is accepted");
  assertRejects(() => save({ title: "t".repeat(TITLE_MAX_CHARS + 1) }), "TITLE_TOO_LONG", /maximum is 120/);

  // body / project
  assertRejects(() => save({ body: "   " }), "BODY_REQUIRED");
  assertRejects(() => save({ project: "" }), "PROJECT_REQUIRED");
  assert.equal(save({ project: "other", body: "another body" }).record.project, "other");

  // kind: every direct kind is accepted; 'snapshot' and nonsense are not.
  let n = 0;
  for (const kind of DIRECT_SAVE_KINDS) {
    assert.equal(save({ kind, body: `body for ${kind} ${n++}` }).record.kind, kind);
  }
  assertRejects(() => save({ kind: "snapshot", body: "{}" }), "SNAPSHOT_REQUIRES_SNAPSHOT_API");
  assertRejects(() => save({ kind: "gossip", body: "x" }), "KIND_INVALID");

  // supersedes
  assertRejects(() => save({ supersedes: "rec_doesnotexist" }), "SUPERSEDES_UNKNOWN", /not in this database/);
  const existing = save({ body: "a record that will be referenced" });
  assert.equal(save({ body: "referencing record", supersedes: existing.record.id }).record.supersedes, existing.record.id);

  // Superseding a record that is already superseded is refused, and nothing is written.
  fx.reopen();
  const countBefore = rowCount(fx);
  assertRejects(() => save({ body: "third link", supersedes: existing.record.id }), "ALREADY_SUPERSEDED");
  fx.reopen();
  assert.equal(rowCount(fx), countBefore, "the refused supersede wrote nothing");
});

test("superseded records are immutable, and live ones can be edited", (t) => {
  fx = fixture(t, "immutable-history");
  const old = save({});
  const fresh = save({ body: "pythonversion token for the new pin", supersedes: old.record.id });
  const plain = save({ body: "an unevidenced record that stays unevidenced" });

  assertRejects(() => updateRecord(fx.store.db, old.record.id, { body: "rewrite history" }), "RECORD_SUPERSEDED_IMMUTABLE");
  assert.equal(getRecord(fx.store.db, old.record.id)?.body, "The project pins Python 3.11 in .python-version");

  // Positive twin on the live record: an update with evidence and a kind may
  // upgrade it to PROVEN.
  const updated = updateRecord(fx.store.db, fresh.record.id, {
    body: "pythonversion token for the new pin, verified",
    status: "PROVEN",
    evidence: EVIDENCE,
    meta: KIND,
  });
  assert.equal(updated.status, "PROVEN");
  assert.equal(updated.meta["evidence"], EVIDENCE);

  // The same rules guard an update as a save: a record that never carried
  // evidence cannot be promoted to PROVEN by an update.
  assertRejects(() => updateRecord(fx.store.db, plain.record.id, { status: "PROVEN" }), "PROVEN_REJECTED", /evidence/i);
  assertRejects(
    () => updateRecord(fx.store.db, plain.record.id, { status: "PROVEN", evidence: EVIDENCE }),
    "PROVEN_REJECTED",
    /evidence_kind/,
  );
  assertRejects(() => updateRecord(fx.store.db, plain.record.id, { status: "SUPERSEDED" }), "STATUS_SUPERSEDED_NOT_SETTABLE");
  assertRejects(() => updateRecord(fx.store.db, "rec_nothing", { body: "x" }), "RECORD_NOT_FOUND");
  assertRejects(() => updateRecord(fx.store.db, plain.record.id, {}), "PATCH_EMPTY");

  // The refusals above changed nothing.
  assert.equal(getRecord(fx.store.db, plain.record.id)?.status, "UNPROVEN");
});

test("delete refuses snapshots and referenced records unless forced", (t) => {
  fx = fixture(t, "delete-guards");
  const junk = save({ body: "sharedtoken junk record" });
  const old = save({ body: "sharedtoken older pin" });
  const fresh = save({ body: "sharedtoken newer pin", supersedes: old.record.id });

  assert.throws(() => deleteRecord(fx.store.db, old.record.id), /referenced by/);
  assert.equal(getRecord(fx.store.db, old.record.id)?.status, "SUPERSEDED", "the refused delete changed nothing");

  // Positive twins.
  deleteRecord(fx.store.db, junk.record.id, { force: true });
  assert.equal(getRecord(fx.store.db, junk.record.id), null);
  assert.deepEqual(searchRecords(fx.store.db, { query: "sharedtoken" }).hits.map((h) => h.id), [fresh.record.id]);

  assert.throws(() => deleteRecord(fx.store.db, "rec_missing", { force: true }), /no record with id/);
});
/* -------------------------------------------------------------------------- */
/* Defect fix: the dedup economy must never swallow an explicit `supersedes`.   */
/* `hashableContent` excludes `supersedes`, so a dedup probe matches the        */
/* target's OWN row; the old branch returned {superseded:null} and the caller   */
/* was told "ok" while nothing was retired.                                     */
/* -------------------------------------------------------------------------- */

test("dedup still writes nothing and returns the existing row when NO supersedes is supplied", (t) => {
  fx = fixture(t, "dedup-economy-kept");

  const first = save({ body: "wombatmarker pins the release toolchain" });
  const again = save({ body: "wombatmarker pins the release toolchain" });

  assert.equal(again.deduplicated, true);
  assert.equal(again.record.id, first.record.id);
  assert.equal(rowCount(fx), 1, "without a supersedes target the economy still holds");
});

test("an explicit supersedes OUTRANKS dedup: identical content still retires the target, read back from the file", (t) => {
  fx = fixture(t, "dedup-plus-supersedes");
  const original = save({ body: "wombatmarker pins the release toolchain" });

  // Identical title/body/kind/project/status => identical content_hash, because
  // `supersedes` is deliberately not hashed. Before the fix the probe below
  // matched the target's own row and returned { superseded: null }.
  const result = save({
    body: "wombatmarker pins the release toolchain",
    supersedes: original.record.id,
  });

  assert.equal(result.deduplicated, false, "a row was written, so this is not a dedup");
  assert.equal(result.superseded, original.record.id, "the requested transition is reported");

  // The FILE is the evidence. No return value can mark a row SUPERSEDED.
  const rows = fx.readFile("SELECT id, supersedes, superseded_by, status FROM records ORDER BY rowid");
  assert.equal(rows.length, 2, "the replacement sits beside the record it retired");

  const target = rows.find((row) => row["id"] === original.record.id);
  const replacement = rows.find((row) => row["id"] === result.record.id);
  assert.ok(target !== undefined, "the original row is still stored, superseded");
  assert.ok(replacement !== undefined, "the replacement row was written");

  assert.equal(target!["status"], "SUPERSEDED", "read from the file, not from the return value");
  assert.equal(target!["superseded_by"], result.record.id);
  assert.equal(replacement!["supersedes"], original.record.id);
  assert.equal(replacement!["superseded_by"], null);
});

test("superseding a DIFFERENT record with content that already exists is refused loudly, and nothing is written", (t) => {
  fx = fixture(t, "supersedes-content-conflict");
  const live = save({ body: "koalamarker is the supported driver" });
  const target = save({ body: "wombatmarker pins the release toolchain" });
  const rowsBefore = rowCount(fx);

  // `live` already holds this exact content, so the dedup probe WILL match, and
  // it is not the record being superseded: the transition cannot be had.
  const error = assertRejects(
    () => save({ body: "koalamarker is the supported driver", supersedes: target.record.id }),
    "SUPERSEDES_CONTENT_CONFLICT",
    /already stores identical content/,
  );
  assert.equal(error.details["conflicting"], live.record.id, "the refusal names the conflicting row");
  assert.equal(error.details["supersedes"], target.record.id);

  assert.equal(rowCount(fx), rowsBefore, "the refused call wrote no row");
  assert.equal(getRecord(fx.store.db, target.record.id)?.superseded_by, null, "the target is still live");
  assert.equal(getRecord(fx.store.db, live.record.id)?.superseded_by, null, "the duplicate is still live");
  assert.equal(getRecord(fx.store.db, live.record.id)?.status, "UNPROVEN", "nothing was demoted either");
});

test("the same call succeeds once the duplicate is deleted: the refusal was the conflict, not supersedes+dedup", (t) => {
  fx = fixture(t, "supersedes-content-resolved");
  const duplicate = save({ body: "koalamarker is the supported driver" });
  const target = save({ body: "wombatmarker pins the release toolchain" });

  deleteRecord(fx.store.db, duplicate.record.id, { force: true });

  // Byte-for-byte the call that was refused one test ago.
  const result = save({ body: "koalamarker is the supported driver", supersedes: target.record.id });
  assert.equal(result.deduplicated, false);
  assert.equal(result.superseded, target.record.id);

  const row = getRecord(fx.store.db, target.record.id);
  assert.equal(row?.status, "SUPERSEDED", "the transition the refusal could not perform now lands");
  assert.equal(row?.superseded_by, result.record.id);
});

/* -------------------------------------------------------------------------- */
/* Global scope (additive): GLOBAL_PROJECT, and scope = project | global | both */
/* -------------------------------------------------------------------------- */

/**
 * The SQL this file's search emitted BEFORE the scope existed, recorded by
 * reading the string the driver was actually handed rather than by reading the
 * source. The default branch is the compatibility guarantee, and "the SQL is
 * unchanged" is only provable against the string itself.
 */
const PRE_SCOPE_SQL_HEAD =
  "SELECT r.id AS id, r.kind AS kind, r.title AS title, r.status AS status,\n" +
  "              r.project AS project, r.updated_at AS updated_at, r.body AS body,\n" +
  "              bm25(records_fts) AS rank\n" +
  "       FROM records_fts\n" +
  "       JOIN records r ON r.rowid = records_fts.rowid\n" +
  "       WHERE ";
const PRE_SCOPE_SQL_TAIL = "\n       ORDER BY rank\n       LIMIT ?";

/**
 * Record the SQL text db.prepare() receives while `run` executes. The search
 * query is assembled by string interpolation, so a source-level reading of it
 * would be a reading of the code, not of what SQLite was asked to do.
 */
function captureSql(run: () => void): string[] {
  const seen: string[] = [];
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    seen.push(sql);
    return original.call(this, sql);
  };
  try {
    run();
  } finally {
    DatabaseSync.prototype.prepare = original;
  }
  return seen;
}

test("an absent scope and scope='project' emit byte-for-byte the pre-scope SQL", (t) => {
  fx = fixture(t, "scope-default-sql");
  save({ title: "probe", body: "scopeprobe in the demo project" });

  // Recorded from the unmodified build. If any of these three changes, the
  // default branch is no longer the behaviour it was added on top of.
  const recorded: Array<[string, () => void]> = [
    [
      "records_fts MATCH ? AND r.project = ? AND r.kind = ? AND r.superseded_by IS NULL",
      () => searchRecords(fx!.store.db, { query: "scopeprobe", project: "demo", kind: "fact" }),
    ],
    ["records_fts MATCH ? AND r.superseded_by IS NULL", () => searchRecords(fx!.store.db, { query: "scopeprobe" })],
    [
      "records_fts MATCH ?",
      () => searchRecords(fx!.store.db, { query: "scopeprobe", include_superseded: true }),
    ],
  ];
  for (const [where, call] of recorded) {
    const seen = captureSql(call);
    assert.equal(seen.length, 1, `one prepared statement expected, got ${seen.length}`);
    assert.equal(seen[0], PRE_SCOPE_SQL_HEAD + where + PRE_SCOPE_SQL_TAIL, `the SQL for WHERE ${where} changed`);
  }

  // scope: "project" spelled out is the same STATEMENT, not merely the same rows.
  const [explicitSql] = captureSql(() =>
    searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", scope: "project" }),
  );
  assert.equal(
    explicitSql,
    PRE_SCOPE_SQL_HEAD + "records_fts MATCH ? AND r.project = ? AND r.superseded_by IS NULL" + PRE_SCOPE_SQL_TAIL,
  );

  // ...and the same rows too, which SQL equality on its own would not prove.
  const absent = searchRecords(fx.store.db, { query: "scopeprobe", project: "demo" });
  const explicit = searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", scope: "project" });
  assert.deepEqual(explicit, absent, "scope:'project' must be indistinguishable from no scope at all");
});

test("GLOBAL_PROJECT is one ordinary project value: writable, and hidden from a project search", (t) => {
  fx = fixture(t, "global-constant");
  assert.equal(GLOBAL_PROJECT, "OpenCode-Global", "the global project name is a contract, not a formatting choice");
  assert.deepEqual([...SEARCH_SCOPES], ["project", "global", "both"]);

  // No write-side change was needed: saveRecord already takes an explicit project.
  const global = save({ project: GLOBAL_PROJECT, title: "host rule", body: "scopeprobe the host always needs a temp root" });
  assert.equal(global.record.project, GLOBAL_PROJECT);
  const local = save({ title: "local rule", body: "scopeprobe this project pins Python" });
  assert.equal(local.record.project, "demo");

  // Default scope: project isolation holds, so the global row is simply not there.
  assert.deepEqual(
    searchRecords(fx.store.db, { query: "scopeprobe", project: "demo" }).hits.map((h) => h.id),
    [local.record.id],
  );
  assert.deepEqual(
    searchRecords(fx.store.db, { query: "scopeprobe", scope: "global" }).hits.map((h) => h.id),
    [global.record.id],
  );

  // The hit shape was NOT widened: a global hit is identifiable by `project`.
  const hit = searchRecords(fx.store.db, { query: "scopeprobe", scope: "global" }).hits[0]!;
  assert.deepEqual(Object.keys(hit).sort(), [
    "excerpt",
    "id",
    "kind",
    "project",
    "status",
    "title",
    "updated_at",
  ]);
  assert.equal(hit.project, GLOBAL_PROJECT, "the caller compares hit.project to GLOBAL_PROJECT; no new field was added");
});

test("scope='global' returns only global rows and ignores a caller project", (t) => {
  fx = fixture(t, "scope-global");
  const local = save({ project: "demo", body: "scopeprobe the demo row" });
  const other = save({ project: "otherproj", body: "scopeprobe the other row" });
  const g1 = save({ project: GLOBAL_PROJECT, body: "scopeprobe the global one" });
  const g2 = save({ project: GLOBAL_PROJECT, body: "scopeprobe the global two" });

  const hits = searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", scope: "global" }).hits;
  assert.deepEqual(
    hits.map((h) => h.id).sort(),
    [g1.record.id, g2.record.id].sort(),
    "only the global rows may come back",
  );
  assert.deepEqual(new Set(hits.map((h) => h.project)), new Set([GLOBAL_PROJECT]));
  assert.ok(!hits.some((h) => h.id === local.record.id), "the caller project is not searched");
  assert.ok(!hits.some((h) => h.id === other.record.id), "an unrelated project is not searched");

  // The explicit project is IGNORED, not refused (documented behaviour): the
  // answer is the same whether or not the caller happened to pass one.
  const withoutProject = searchRecords(fx.store.db, { query: "scopeprobe", scope: "global" }).hits;
  assert.deepEqual(withoutProject.map((h) => h.id).sort(), hits.map((h) => h.id).sort());
});

test("scope='both' returns project AND global, project hits first, FTS rank preserved inside each group", (t) => {
  fx = fixture(t, "scope-both");
  const local: string[] = [];
  // Long bodies naming the token twice rank WORSE than the short, token-dense
  // global rows below, so plain FTS rank really does interleave the two scopes.
  // The grouping assertion below is therefore not vacuous.
  for (let i = 0; i < 3; i++) {
    local.push(save({ project: "demo", title: `P${i}`, body: `scopeprobe ${"filler ".repeat(60)} scopeprobe tail${i}` }).record.id);
  }
  const global: string[] = [];
  for (let i = 0; i < 3; i++) {
    global.push(save({ project: GLOBAL_PROJECT, title: `G${i}`, body: `scopeprobe scopeprobe scopeprobe g${i}` }).record.id);
  }
  const foreign = save({ project: "otherproj", title: "X", body: "scopeprobe in a third project" }).record.id;

  const plain = searchRecords(fx.store.db, { query: "scopeprobe", limit: 20 }).hits.map((h) => h.id);
  assert.equal(plain.length, 7, "all seven rows match the query across all three projects");
  const firstGlobal = plain.findIndex((id) => global.includes(id));
  const lastLocal = plain.map((id) => local.includes(id)).lastIndexOf(true);
  assert.ok(
    firstGlobal >= 0 && lastLocal >= 0 && firstGlobal < lastLocal,
    `plain rank order must interleave the scopes or this test proves nothing: ${plain.join(",")}`,
  );

  const both = searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", limit: 20, scope: "both" });
  assert.equal(both.truncated, false, "six hits under a cap of 20 is the whole (small) result");
  const ids = both.hits.map((h) => h.id);
  assert.equal(ids.length, 6, "the current project plus the global project, and nothing else");
  assert.ok(!ids.includes(foreign), "a row in an unrelated project must never leak into scope='both'");

  const firstGroup = ids.filter((id) => local.includes(id));
  const secondGroup = ids.filter((id) => global.includes(id));
  assert.equal(firstGroup.length, 3);
  assert.equal(secondGroup.length, 3);
  assert.deepEqual(ids, [...firstGroup, ...secondGroup], "every project hit must come strictly before every global hit");
  // Within each group, FTS rank still decides: each group is the plain order,
  // restricted to that group.
  assert.deepEqual(firstGroup, plain.filter((id) => local.includes(id)), "FTS rank order is preserved inside the project group");
  assert.deepEqual(secondGroup, plain.filter((id) => global.includes(id)), "FTS rank order is preserved inside the global group");
});

test("SUPERSEDED stays hidden by default under every scope, and returns only on request", (t) => {
  fx = fixture(t, "scope-superseded");
  const oldLocal = save({ project: "demo", body: "scopeprobe the old local pin" });
  const newLocal = save({ project: "demo", body: "scopeprobe the new local pin", supersedes: oldLocal.record.id });
  const oldGlobal = save({ project: GLOBAL_PROJECT, body: "scopeprobe the old global rule" });
  const newGlobal = save({ project: GLOBAL_PROJECT, body: "scopeprobe the new global rule", supersedes: oldGlobal.record.id });

  const livePerScope: Array<[string, string[]]> = [
    ["absent", [newLocal.record.id]],
    ["project", [newLocal.record.id]],
    ["global", [newGlobal.record.id]],
    ["both", [newLocal.record.id, newGlobal.record.id]],
  ];
  for (const [label, expected] of livePerScope) {
    const scope = label === "absent" ? undefined : (label as SearchScope);
    const hits = searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", scope }).hits;
    assert.deepEqual(hits.map((h) => h.id).sort(), [...expected].sort(), `live rows for scope ${label}`);
    for (const hit of hits) {
      assert.notEqual(hit.status, "SUPERSEDED", `scope ${label} returned the retired row ${hit.id}`);
    }
    assert.ok(!hits.some((h) => h.id === oldLocal.record.id), `the retired local row leaked into scope ${label}`);
    assert.ok(!hits.some((h) => h.id === oldGlobal.record.id), `the retired global row leaked into scope ${label}`);
  }

  // Positive twin: the one argument that does reach history still reaches BOTH
  // scopes, so scope and include_superseded stay independent.
  const withHistory = searchRecords(fx.store.db, {
    query: "scopeprobe",
    project: "demo",
    scope: "both",
    include_superseded: true,
  });
  assert.equal(withHistory.hits.length, 4, "include_superseded still spans project and global");
  assert.deepEqual(new Set(withHistory.hits.map((h) => h.status)), new Set(["SUPERSEDED", "UNPROVEN"]));
});

test("an unknown scope, and scope='both' with no project, are refused by code", (t) => {
  fx = fixture(t, "scope-refusals");
  save({ project: "demo", body: "scopeprobe the demo row" });
  save({ project: GLOBAL_PROJECT, body: "scopeprobe the global row" });

  assertRejects(
    () => searchRecords(fx!.store.db, { query: "scopeprobe", scope: "everything" as SearchScope }),
    "SCOPE_INVALID",
    /allowed scopes are project, global, both/,
  );
  assertRejects(
    () => searchRecords(fx.store.db, { query: "scopeprobe", scope: 7 as unknown as SearchScope }),
    "SCOPE_INVALID",
  );
  // There is no "current project" to put in front of the global rows, so the
  // call is refused rather than answered with a scope the caller did not ask for.
  const noProject = assertRejects(
    () => searchRecords(fx.store.db, { query: "scopeprobe", scope: "both" }),
    "SCOPE_PROJECT_REQUIRED",
    /cannot be resolved without a project/,
  );
  assert.equal(noProject.details["project"], null);

  // Positive twins: all three declared scopes work on this very fixture, and the
  // refusals above left the rows alone.
  assert.equal(searchRecords(fx.store.db, { query: "scopeprobe", project: "demo" }).hits.length, 1);
  assert.equal(searchRecords(fx.store.db, { query: "scopeprobe", scope: "global" }).hits.length, 1);
  assert.equal(searchRecords(fx.store.db, { query: "scopeprobe", project: "demo", scope: "both" }).hits.length, 2);
});

test("a project name containing SQL is escaped in the scope ORDER BY, not concatenated", (t) => {
  fx = fixture(t, "scope-injection");
  const local = save({ project: "demo", body: "scopeprobe the demo row" });
  const foreign = save({ project: "otherproj", body: "scopeprobe the other row" });
  const global = save({ project: GLOBAL_PROJECT, body: "scopeprobe the global row" });
  const hostile = "a' OR '1'='1";

  // The literal's single quotes are doubled, so the hostile name matches only
  // itself - and it owns no rows, so the global row is all that comes back. An
  // unescaped concatenation would instead return every project in the database.
  const widened = searchRecords(fx.store.db, { query: "scopeprobe", project: hostile, scope: "both", limit: 20 }).hits;
  assert.deepEqual(widened.map((h) => h.id), [global.record.id], "a crafted project name must not widen the WHERE clause");
  assert.ok(!widened.some((h) => h.id === local.record.id || h.id === foreign.record.id));

  // The same name is still searchable AS ITSELF, so this is escaping, not a ban.
  const own = save({ project: hostile, body: "scopeprobe a row in the hostile project" });
  const both = searchRecords(fx.store.db, { query: "scopeprobe", project: hostile, scope: "both", limit: 20 }).hits;
  assert.deepEqual(
    both.map((h) => h.id),
    [own.record.id, global.record.id],
    "the escaped project sorts before the global row",
  );
});
