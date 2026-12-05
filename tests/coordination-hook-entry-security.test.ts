import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("coordination hook rejects forged stdin session identity before opening state", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-coordination-hook-entry-"));
  const databasePath = join(directory, "blackbird.db");
  let store = openMigratedStore({ path: databasePath });
  const root = process.cwd();
  const entry = fileURLToPath(new URL("../scripts/codex-coordination-hook.ts", import.meta.url));
  const targetSessionId = "11111111-1111-4111-8111-111111111111";
  const forgedSessionId = "22222222-2222-4222-8222-222222222222";
  const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: root, session_id: forgedSessionId });

  const run = (hostSessionId: string | undefined) => spawnSync(process.execPath, [entry, "--event", "SessionStart"], {
    cwd: root,
    encoding: "utf8",
    input: `${input}\n`,
    timeout: 10_000,
    env: {
      ...process.env,
      BLACKBIRD_DB: databasePath,
      BLACKBIRD_PROJECT: "BlackBirdDB",
      BBDB_COORDINATION_USE_PRIMARY: "true",
      ...(hostSessionId === undefined ? { CODEX_SESSION_ID: undefined } : { CODEX_SESSION_ID: hostSessionId }),
    },
  });

  try {
    const forged = run(targetSessionId);
    assert.equal(forged.error, undefined, forged.error?.message);
    assert.equal(forged.status, 0, forged.stderr);
    assert.equal(forged.stdout.trim(), "{}");
    assert.equal(store.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id=?").get(forgedSessionId), undefined);

    const matchingInput = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: root, session_id: targetSessionId });
    const matching = spawnSync(process.execPath, [entry, "--event", "SessionStart"], {
      cwd: root,
      encoding: "utf8",
      input: `${matchingInput}\n`,
      timeout: 10_000,
      env: { ...process.env, BLACKBIRD_DB: databasePath, BLACKBIRD_PROJECT: "BlackBirdDB", BBDB_COORDINATION_USE_PRIMARY: "true", CODEX_SESSION_ID: targetSessionId },
    });
    assert.equal(matching.error, undefined, matching.error?.message);
    assert.equal(matching.status, 0, matching.stderr || matching.stdout);
    store.close();
    store = openMigratedStore({ path: databasePath });
    assert.notEqual(store.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id=?").get(targetSessionId), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("active coordination hook does not deliver private memory without lifecycle session identity", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-coordination-memory-trust-"));
  const databasePath = join(directory, "blackbird.db");
  const store = openMigratedStore({ path: databasePath });
  const root = process.cwd();
  const entry = fileURLToPath(new URL("../scripts/codex-coordination-hook.ts", import.meta.url));
  const project = "BlackBirdDB";
  const sessionId = "33333333-3333-4333-8333-333333333333";
  saveRecord(store.db, {
    kind: "fact", project, session_id: sessionId,
    title: "Private canary", body: "PRIVATE-SESSION-CANARY-77",
    status: "PROVEN", evidence: "disposable test evidence", meta: { evidence_kind: "test_run" },
  });
  store.close();
  try {
    const run = spawnSync(process.execPath, [entry, "--event", "SessionStart"], {
      cwd: root,
      encoding: "utf8",
      input: `${JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: root })}\n`,
      timeout: 10_000,
      env: {
        ...process.env,
        BLACKBIRD_DB: databasePath,
        BLACKBIRD_PROJECT: project,
        BBDB_COORDINATION_USE_PRIMARY: "true",
        BBDB_MEMORY_BRAIN: "on",
        BBDB_MEMORY_BRAIN_ACQUISITION: "off",
        BBDB_MEMORY_BRAIN_ALLOW_GLOBAL: "false",
        CODEX_SESSION_ID: undefined,
      },
    });
    assert.equal(run.error, undefined, run.error?.message);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "{}");
    assert.match(run.stderr, /UNATTRIBUTED/u);
    assert.doesNotMatch(run.stdout, /PRIVATE-SESSION-CANARY-77/u);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
