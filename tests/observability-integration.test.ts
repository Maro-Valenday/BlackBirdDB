import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import { createServer } from "../src/mcp/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("MCP runtime observer reaches retrieval and SQLite boundaries and async close flushes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-observability-integration-"));
  const dbPath = join(root, "blackbird.sqlite");
  const seed = openMigratedStore({ path: dbPath });
  seed.close();
  const runtime = createObservabilityRuntime({ enabled: true, env: { BBDB_OTEL_ENABLED: "true" } });
  const server = createServer({
    env: { BLACKBIRD_DB: dbPath, BBDB_OTEL_ENABLED: "true" },
    root,
    defaultProject: "observability-integration",
    runtimeObservability: runtime,
  });
  t.after(async () => {
    await server.closeAsync();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const save = JSON.parse(server.handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "memory_save", arguments: { title: "telemetry fixture", body: "bounded fixture", kind: "fact", project: "observability-integration" } },
  })) ?? "{}");
  assert.equal(save.result?.isError, undefined);
  const search = JSON.parse(server.handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "telemetry", project: "observability-integration" } },
  })) ?? "{}");
  assert.equal(search.result?.isError, undefined);

  const spans = runtime.snapshot().spans;
  assert.ok(spans.some((span) => span.name === "mcp.call"));
  assert.ok(spans.some((span) => span.name === "retrieval.candidates"));
  assert.ok(spans.some((span) => span.name === "retrieval.ranking"));
  assert.ok(spans.some((span) => span.name === "sqlite.transaction"));
  assert.ok(spans.every((span) => !JSON.stringify(span).includes("bounded fixture")));
});
