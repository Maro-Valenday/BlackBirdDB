import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeQuery } from "../src/core/normalize.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

const QUERY = "This is one controlled TEST_ONLY verification of automatic BBDB Memory Brain injection. Do not call tools, do not request tools, and do not perform any file or shell action. Using only the memory context automatically supplied before the upstream request, answer this question in one or two short sentences: what production schema version and integrity-check result are recorded for BlackBirdDB? Include the marker BBDB_TEST_ONLY_REAL_PROXY_20261122103700312_e95d1a37 and explicitly call it TEST_ONLY, temporary, and not a project fact.";

test("long structured prompts retain the final technical question within the bounded retrieval terms", () => {
  const normalized = normalizeQuery(QUERY);
  assert.ok(normalized.terms.length <= 32);
  for (const term of ["production", "schema", "version", "integrity", "check"]) {
    assert.ok(normalized.searchTerms.includes(term), `missing prioritized term ${term}`);
  }
  assert.ok(normalized.searchTerms.length <= 32);
});

test("bounded tail prioritization recovers a technical fact that legacy first-32 FTS misses", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-long-query-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  try {
    const saved = saveRecord(store.db, {
      title: "V22 database health",
      body: "schema version 22 integrity check result foreign key violations 0",
      kind: "fact",
      project: "Lab-Alpha",
      status: "PROVEN",
      evidence: "disposable retrieval fixture",
      meta: { evidence_kind: "test_run" },
      stability: "durable",
    });

    const legacyTokens = [...QUERY.matchAll(/[\p{L}\p{N}_]+/gu)].slice(0, 32).map((match) => match[0]);
    const legacyMatch = legacyTokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
    const legacyRows = store.db.prepare("SELECT r.id FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ?").all(legacyMatch);
    assert.equal(legacyRows.length, 0, "the legacy first-32 expression should miss the fixture's late technical terms");

    const result = retrieve(store.db, {
      query: QUERY,
      project: "Lab-Alpha",
      scope: "project",
      limit: 5,
      maxChars: 2_000,
      now: "2026-11-22T00:00:00.000Z",
    });
    assert.equal(result.hits[0]?.id, saved.record.id);
    assert.ok(result.diagnostics.query_terms.includes("schema"));
    assert.ok(result.diagnostics.query_terms.includes("integrity"));
    assert.equal(result.hits[0]?.status, "PROVEN");
    assert.equal(result.hits[0]?.project, "Lab-Alpha");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
