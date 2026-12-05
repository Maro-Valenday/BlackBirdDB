import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createUiServer, type UiServerHandle } from "../src/ui/server.ts";
import { SCHEMA_VERSION } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

async function request(ui: UiServerHandle, path: string): Promise<Response> {
  if (!ui.server.listening) await new Promise<void>((resolve) => ui.server.once("listening", () => resolve()));
  return fetch(`http://${ui.host}:${ui.port}${path}`, { headers: { authorization: `Bearer ${ui.token}`, host: `${ui.host}:${ui.port}` } });
}

test("operational control center exposes bounded identity, coverage and diagnostics from the primary DB", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ui-operational-"));
  const dbPath = join(root, "blackbird.db");
  const store = openMigratedStore({ path: dbPath });
  store.close();
  const testEnv = { ...process.env, BLACKBIRD_DB: dbPath, BLACKBIRD_BAE_DB: undefined };
  const ui = createUiServer({ dbPath, root: process.cwd(), env: testEnv, port: 0, token: "operational-test" });
  t.after(async () => {
    await ui.close(); rmSync(root, { recursive: true, force: true });
  });

  const identity = await request(ui, "/api/db-identity");
  assert.equal(identity.status, 200);
  const identityBody = await identity.json() as { primary?: { databasePath?: string; schemaVersion?: number; readOnly?: boolean }; comparison?: { sameCanonicalPath?: boolean; sameSchemaVersion?: boolean } };
  assert.equal(identityBody.primary?.databasePath, dbPath);
  assert.equal(identityBody.primary?.schemaVersion, SCHEMA_VERSION);
  assert.equal(identityBody.primary?.readOnly, true);
  assert.equal(identityBody.comparison?.sameCanonicalPath, true);
  assert.equal(identityBody.comparison?.sameSchemaVersion, true);

  const coverage = await request(ui, "/api/coverage");
  assert.equal(coverage.status, 200);
  const coverageBody = await coverage.json() as { discoveredModules?: Array<{ sourceFile?: string }>; summary?: { discovered?: number; missingRegistry?: number } };
  assert.ok((coverageBody.summary?.discovered ?? 0) > 0);
  assert.equal(typeof coverageBody.summary?.missingRegistry, "number");
  assert.ok(coverageBody.discoveredModules?.some((module) => module.sourceFile === "src/ui/server.ts"));

  const diagnostics = await request(ui, "/api/diagnostics");
  assert.equal(diagnostics.status, 200);
  const diagnosticBody = await diagnostics.json() as { checks?: Array<{ id?: string; status?: string }> };
  assert.ok(diagnosticBody.checks?.some((check) => check.id === "core.health" && check.status === "PASS"));
  assert.ok(diagnosticBody.checks?.some((check) => check.id === "codex.hooks" && check.status === "UNKNOWN"));

  const operational = await request(ui, "/api/operational");
  assert.equal(operational.status, 200);
  const operationalBody = await operational.json() as { source?: string; identity?: unknown; coverage?: unknown; diagnostics?: unknown; profile?: unknown; runtimeChain?: unknown; subsystems?: unknown };
  assert.equal(operationalBody.source, "primary.sqlite");
  assert.ok(operationalBody.identity !== undefined);
  assert.ok(operationalBody.coverage !== undefined);
  assert.ok(operationalBody.diagnostics !== undefined);
  assert.ok(operationalBody.profile !== undefined);
  assert.ok(operationalBody.runtimeChain !== undefined);
  assert.ok(operationalBody.subsystems !== undefined);
});

test("database identity reports explicit BAE sidecar mismatch instead of merging it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ui-identity-mismatch-"));
  const primary = join(root, "primary.db");
  const sidecar = join(root, "legacy-bae.db");
  const primaryStore = openMigratedStore({ path: primary }); primaryStore.close();
  const sidecarStore = openMigratedStore({ path: sidecar }); sidecarStore.close();
  const ui = createUiServer({ dbPath: primary, root: process.cwd(), env: { ...process.env, BLACKBIRD_DB: primary, BLACKBIRD_BAE_DB: sidecar }, port: 0, token: "identity-mismatch" });
  t.after(async () => {
    await ui.close();
    rmSync(root, { recursive: true, force: true });
  });
  const response = await request(ui, "/api/db-identity");
  assert.equal(response.status, 200);
  const body = await response.json() as { components?: Array<{ componentId?: string; databasePath?: string; legacyStorage?: { detected?: boolean } }>; comparison?: { status?: string; conflicts?: string[] } };
  const bae = body.components?.find((item) => item.componentId === "bae");
  assert.equal(bae?.databasePath, sidecar);
  assert.equal(bae?.legacyStorage?.detected, true);
  assert.equal(body.comparison?.status, "FAIL");
  assert.ok(body.comparison?.conflicts?.includes("DATABASE_PATH_MISMATCH"));
});
