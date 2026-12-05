import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import { openStore, withTransaction } from "../src/core/store.ts";
import { migrate } from "../src/core/store.ts";
import { portableBase } from "./support/portable.ts";

test("shared transaction wrapper records bounded sqlite telemetry when attached to a store", () => {
  const dir = mkdtempSync(join(portableBase(), "bbdb-observability-sqlite-"));
  const path = join(dir, "blackbird.db");
  const runtime = createObservabilityRuntime({ enabled: true, env: { BBDB_OTEL_ENABLED: "true" } });
  const store = openStore({ path, schemaCheck: "skip", observability: runtime });
  try {
    migrate(store.db);
    withTransaction(store.db, () => {
      store.db.prepare("CREATE TABLE IF NOT EXISTS telemetry_probe(value TEXT)").run();
    });
    assert.throws(() => withTransaction(store.db, () => { throw new Error("SQLITE_BUSY probe"); }), /SQLITE_BUSY probe/);
    const snapshot = runtime.snapshot();
    const spans = snapshot.spans.filter((span) => span.name === "sqlite.transaction");
    assert.equal(spans.length, 2);
    assert.equal(spans[0]?.status, "OK");
    assert.equal(spans[1]?.status, "ERROR");
    assert.equal(snapshot.metrics.some((metric) => metric.name === "bbdb.sqlite.transaction.duration_ms"), true);
    assert.equal(snapshot.metrics.some((metric) => metric.name === "bbdb.sqlite.transaction.errors"), true);
    assert.equal(JSON.stringify(snapshot).includes("SQLITE_BUSY probe"), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
