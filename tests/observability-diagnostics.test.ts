import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import { createUiServer, type UiServerHandle } from "../src/ui/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

async function listening(ui: UiServerHandle): Promise<void> {
  if (ui.server.listening) return;
  await new Promise<void>((resolve) => ui.server.once("listening", () => resolve()));
}

test("UI diagnostics exposes bounded runtime telemetry without sensitive endpoint data", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-observability-ui-"));
  const dbPath = join(root, "blackbird.db");
  const store = openMigratedStore({ path: dbPath });
  store.close();
  const runtime = createObservabilityRuntime({
    enabled: true,
    env: {
      BBDB_OTEL_ENABLED: "true",
      BBDB_OTLP_ENDPOINT: "https://user:password@example.test/v1?token=secret",
    },
  });
  const span = runtime.startSpan("diagnostic.test", { attributes: { component: "test", content: "must not appear" } });
  span.end();
  const ui = createUiServer({ dbPath, root, port: 0, token: "diagnostics-token", runtimeObservability: runtime });
  t.after(async () => {
    await ui.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  await listening(ui);
  const response = await fetch(`http://${ui.host}:${ui.port}/api/diagnostics`, { headers: { authorization: `Bearer ${ui.token}`, host: `${ui.host}:${ui.port}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as { observability?: { status?: string; counts?: { spans?: number }; config?: { endpoint?: string | null }; slow_operations?: unknown[] } };
  assert.equal(body.observability?.status, "OBSERVED");
  assert.equal(body.observability?.counts?.spans, 1);
  assert.equal(body.observability?.config?.endpoint, "https://example.test/v1");
  assert.ok((body.observability?.slow_operations?.length ?? 0) >= 1);
  assert.equal(JSON.stringify(body).includes("password"), false);
  assert.equal(JSON.stringify(body).includes("secret"), false);
});

test("UI diagnostics reports safe unavailable state when runtime is not attached", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-observability-ui-unavailable-"));
  const dbPath = join(root, "blackbird.db");
  const store = openMigratedStore({ path: dbPath });
  store.close();
  const ui = createUiServer({ dbPath, root, port: 0, token: "diagnostics-token" });
  t.after(async () => {
    await ui.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  await listening(ui);
  const response = await fetch(`http://${ui.host}:${ui.port}/api/diagnostics`, { headers: { authorization: `Bearer ${ui.token}`, host: `${ui.host}:${ui.port}` } });
  assert.equal(response.status, 200);
  const body = await response.json() as { observability?: { status?: string; reason?: string } };
  assert.deepEqual(body.observability, { status: "UNAVAILABLE", reason: "runtime_observability_not_attached" });
});
