import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addObservation, clearInvestigationActivation, loadInvestigation, startInvestigation } from "../src/core/causal-investigation.ts";
import { MIGRATIONS, SCHEMA_VERSION, migrate, openStore } from "../src/core/store.ts";

test("V19 stores causal investigation state and activation in the primary SQLite database", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-causal-primary-"));
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  const path = join(dir, "blackbird.db");
  const sidecar = join(dir, "sidecar");
  const store = openStore({ path, schemaCheck: "skip" });
  try {
    migrate(store.db);
    assert.equal(SCHEMA_VERSION, MIGRATIONS.at(-1)?.version);
    assert.equal(MIGRATIONS.find((migration) => migration.version === 19)?.version, 19);
    assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
    const options = { primaryDb: store.db, stateDir: sidecar };
    const identity = { project: "primary-test", root, session_id: "session-primary" };
    const started = startInvestigation({ ...identity, objective: "verify primary causal state" }, options);
    const added = addObservation({ ...identity, kind: "test", summary: "primary observation", source: "test" }, options);
    assert.equal(added.deduplicated, false);
    const loaded = loadInvestigation(identity, options);
    assert.equal(loaded?.state.id, started.id);
    assert.equal(loaded?.state.observations.some((row) => row.summary === "primary observation"), true);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM causal_investigations").get() as { count: number }).count, 1);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS count FROM causal_investigation_activation").get() as { count: number }).count, 1);
    assert.equal(existsSync(sidecar), false);
    assert.equal(clearInvestigationActivation(identity, options), true);
    assert.equal(loadInvestigation(identity, options), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
