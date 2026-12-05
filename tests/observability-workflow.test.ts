import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";

test("retrieval emits bounded shared telemetry when an observer is supplied", (t) => {
  const dir = mkdtempSync(join(portableBase(), "bbdb-observability-workflow-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.db.prepare(`INSERT INTO records
    (id, kind, project, session_id, title, body, meta, status, supersedes,
     superseded_by, content_hash, created_at, updated_at, stability, source)
    VALUES (?, 'fact', ?, NULL, ?, ?, '{}', 'PROVEN', NULL, NULL, ?, ?, ?, 'normal', NULL)`).run(
    "rec_observe_1", "demo", "Telemetry retrieval", "shared telemetry candidate", "hash_observe_1", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z",
  );
  const runtime = createObservabilityRuntime({ enabled: true, env: { BBDB_OTEL_ENABLED: "true" } });
  const result = retrieve(store.db, { query: "telemetry", project: "demo", observability: runtime });
  assert.equal(result.hits.length, 1);
  const names = runtime.snapshot().spans.map((span) => span.name);
  assert.deepEqual(names, ["retrieval.candidates", "retrieval.ranking"]);
  assert.equal(runtime.snapshot().metrics.some((metric) => metric.name === "bbdb.retrieval.results"), true);
});

test("Codex hook closes one lifecycle span on an early fail-open return", () => {
  const runtime = createObservabilityRuntime({ enabled: true, env: { BBDB_OTEL_ENABLED: "true" } });
  const result = runCodexContextHook({
    event: "SessionStart",
    cwd: "C:\\path-that-does-not-exist",
    session_id: "session-observe-1",
    source: "startup",
  }, {
    BBDB_AUTO_CONTEXT_ENABLED: "false",
    BBDB_HOOK_BRIDGE_ONLY: "true",
  }, undefined, undefined, undefined, runtime);
  assert.equal(result, "");
  const span = runtime.snapshot().spans.find((row) => row.name === "codex.hook");
  assert.ok(span);
  assert.equal(span.status, "OK");
  assert.equal(span.attributes.output_bytes, 0);
});
