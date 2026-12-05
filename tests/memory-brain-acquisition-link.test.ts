import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { listCandidates } from "../src/core/candidates.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { createMemoryBrain } from "../src/memory-brain/index.ts";

test("canonical acquisition links its candidate without changing UNPROVEN status", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-memory-acquisition-link-"));
  const store = openMigratedStore({ path: join(directory, "blackbird.db") });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

  const identity = { project: "acquisition-link-project", root: join(directory, "root"), session: "link-session" } as const;
  const brain = createMemoryBrain({ db: store.db, identity });
  const event = {
    text: "Remember the durable acquisition link marker ACQ-LINK-731.",
    source: "user" as const,
    explicitRemember: true,
    evidence: { source: "user" as const, kind: "user_statement" as const, text: "The user confirmed this durable rule." },
  };

  const first = brain.acquire(event, { persistCanonical: true });
  assert.equal(first.disposition, "KEEP");
  assert.ok(first.canonical);
  const candidates = listCandidates(store.db, identity.project);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.status, "UNPROVEN");
  assert.equal(candidates[0]?.promoted_record_id, first.canonical?.id);

  const duplicate = brain.acquire(event, { persistCanonical: true });
  assert.equal(duplicate.candidateStored, false);
  assert.equal(duplicate.canonical, null);
  assert.equal(listCandidates(store.db, identity.project)[0]?.promoted_record_id, first.canonical?.id);
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM records WHERE project=?").get(identity.project) as { n: number }).n, 1);
});
