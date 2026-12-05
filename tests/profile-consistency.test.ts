import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { auditProfileConsistency } from "../src/core/profile-consistency.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/^\/(?:[A-Za-z]):/u, (value) => value.slice(1));

test("profile consistency passes the current Lite/UI source boundaries", () => {
  const report = auditProfileConsistency(repoRoot);
  assert.equal(report.status, "PASS");
  assert.equal(report.profiles.lite.uiImport, false);
  assert.equal(report.profiles.lite.httpListener, false);
  assert.equal(report.profiles.ui.coreImport, true);
  assert.equal(report.profiles.ui.databaseImport, true);
  const migrations = report.checks.find((item) => item.id === "shared.migrations");
  assert.equal(migrations?.status, "PASS");
  assert.match(migrations?.reason ?? "", /V23 migration registry with V22 continuity/u);
  assert.deepEqual(migrations?.evidence, ["src/core/store.ts", "src/core/migrate-v22.ts", "src/core/migrate-v23.ts"]);
});

test("profile consistency reports a Lite UI import as FAIL instead of assuming equivalence", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-profile-consistency-ui-import-"));
  try {
    mkdirSync(join(root, "src", "core"), { recursive: true });
    mkdirSync(join(root, "src", "mcp"), { recursive: true });
    mkdirSync(join(root, "src", "ui"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    mkdirSync(join(root, "src", "codex"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { lite: "node src/mcp/server.ts", ui: "node scripts/bbdb-ui.ts" } }));
    writeFileSync(join(root, "src", "mcp", "server.ts"), 'import { createUiServer } from "../ui/server.ts";');
    writeFileSync(join(root, "src", "mcp", "tools.ts"), "export function memorySearch() { return []; }");
    writeFileSync(join(root, "scripts", "bbdb-ui.ts"), 'import { createUiServer } from "../src/ui/server.ts"; const dbPath = "x";');
    writeFileSync(join(root, "src", "ui", "server.ts"), 'import { openStore } from "../core/store.ts";');
    writeFileSync(join(root, "src", "core", "store.ts"), 'export const SCHEMA_VERSION = 20; import { MIGRATION_V19 } from "./migrate-v19.ts"; import { MIGRATION_V20 } from "./migrate-v20.ts"; export const MIGRATIONS = [MIGRATION_V19, MIGRATION_V20];');
    writeFileSync(join(root, "src", "core", "retrieval.ts"), "export function retrieve() {}");
    writeFileSync(join(root, "src", "core", "policy.ts"), "export function policy() {}");
    writeFileSync(join(root, "src", "core", "runtime-trace.ts"), "export function trace() {}");
    writeFileSync(join(root, "src", "core", "migrate-v19.ts"), "export const MIGRATION_V19 = { version: 19 };");
    writeFileSync(join(root, "src", "core", "migrate-v20.ts"), "export const MIGRATION_V20 = { version: 20 };");
    const report = auditProfileConsistency(root);
    assert.equal(report.status, "FAIL");
    assert.equal(report.profiles.lite.uiImport, true);
    assert.equal(report.checks.find((item) => item.id === "lite.no-ui-import")?.status, "FAIL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("profile consistency reports missing migration wiring without mutating the fixture", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-profile-consistency-migration-"));
  try {
    mkdirSync(join(root, "src", "core"), { recursive: true });
    mkdirSync(join(root, "src", "mcp"), { recursive: true });
    mkdirSync(join(root, "src", "ui"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { lite: "node src/mcp/server.ts", ui: "node scripts/bbdb-ui.ts" } }));
    writeFileSync(join(root, "src", "mcp", "server.ts"), "import { openStore } from \"../core/store.ts\";");
    writeFileSync(join(root, "src", "mcp", "tools.ts"), "export function retrievePolicy() {}");
    writeFileSync(join(root, "scripts", "bbdb-ui.ts"), "import { createUiServer } from \"../src/ui/server.ts\"; const dbPath = \"x\";");
    writeFileSync(join(root, "src", "ui", "server.ts"), 'import { openStore } from "../core/store.ts";');
    writeFileSync(join(root, "src", "core", "store.ts"), "export const SCHEMA_VERSION = 18;");
    writeFileSync(join(root, "src", "core", "retrieval.ts"), "export function retrieve() {}");
    writeFileSync(join(root, "src", "core", "policy.ts"), "export function policy() {}");
    writeFileSync(join(root, "src", "core", "runtime-trace.ts"), "export function trace() {}");
    const report = auditProfileConsistency(root);
    assert.equal(report.status, "FAIL");
    assert.equal(report.checks.find((item) => item.id === "shared.migrations")?.status, "FAIL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
