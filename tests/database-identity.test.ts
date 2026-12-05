import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compareDatabaseIdentities, inspectDatabaseIdentity } from "../src/core/database-identity.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/core/store.ts";
import { openMigratedStore, openMigratedStoreAtVersion } from "./support/migrated-store.ts";

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("database identity reports a current read-only primary without mutating it", () => {
  const root = scratch("bbdb-identity-current-");
  const path = join(root, "primary.sqlite");
  const store = openMigratedStore({ path });
  store.close();
  try {
    const identity = inspectDatabaseIdentity({ componentId: "integration.mcp", configuredPath: path, cwd: root, pid: 4321, config: {
      BLACKBIRD_DB: path,
      bearerToken: "secret-value",
      database_url: "postgres://user:password@example.invalid/db",
      connection_string: "Server=example.invalid;Password=secret",
      session_cookie: "session=secret",
      jwt: "eyJhbGciOiJIUzI1NiJ9.secret.signature",
    } });
    assert.equal(identity.status, "PASS");
    assert.equal(identity.schemaVersion, SCHEMA_VERSION);
    assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
    assert.equal(MIGRATIONS.at(-1)?.name, "revision_aware_context_dependencies_and_delivery");
    assert.equal(identity.lastMigration?.name, "revision_aware_context_dependencies_and_delivery");
    assert.equal(identity.databasePath, path);
    assert.equal(identity.canonicalPath !== null, true);
    assert.equal(identity.readOnly, true);
    assert.equal(identity.pid, 4321);
    assert.equal(identity.config.bearerToken, "[REDACTED]");
    assert.equal(identity.config.database_url, "[REDACTED]");
    assert.equal(identity.config.connection_string, "[REDACTED]");
    assert.equal(identity.config.session_cookie, "[REDACTED]");
    assert.equal(identity.config.jwt, "[REDACTED]");
    assert.equal(identity.integrity.quickCheck, "ok");
    assert.equal(identity.integrity.integrityCheck, "ok");
    assert.equal(identity.integrity.foreignKeyViolations, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("database identity distinguishes absent, outdated and explicit legacy stores", () => {
  const root = scratch("bbdb-identity-states-");
  const absent = join(root, "missing.sqlite");
  const oldPath = join(root, "old.sqlite");
  const primary = join(root, "primary.sqlite");
  const sidecar = join(root, "legacy.sqlite");
  const old = openMigratedStoreAtVersion(18, { path: oldPath });
  old.close();
  const current = openMigratedStore({ path: primary });
  current.close();
  mkdirSync(root, { recursive: true });
  const sidecarStore = openMigratedStore({ path: sidecar });
  sidecarStore.close();
  try {
    const missing = inspectDatabaseIdentity({ componentId: "ui.local-dashboard", configuredPath: absent, cwd: root });
    assert.equal(missing.status, "BLOCKED");
    assert.equal(missing.reason, "DATABASE_ABSENT");
    assert.equal(existsSync(absent), false);

    const outdated = inspectDatabaseIdentity({ componentId: "maintenance.cli", configuredPath: oldPath, cwd: root });
    assert.equal(outdated.status, "BLOCKED");
    assert.equal(outdated.reason, "SCHEMA_OUTDATED");
    assert.equal(outdated.schemaVersion, 18);

    const legacy = inspectDatabaseIdentity({ componentId: "bae", configuredPath: sidecar, cwd: root, primaryPath: primary, legacyPaths: [sidecar] });
    assert.equal(legacy.status, "PASS");
    assert.equal(legacy.legacyStorage.detected, true);
    assert.equal(legacy.legacyStorage.reason, "KNOWN_LEGACY_PATH");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("environment and default path resolution are explicit and deterministic", () => {
  const root = scratch("bbdb-identity-resolution-");
  try {
    const fromEnv = inspectDatabaseIdentity({ componentId: "codex.hooks", envKey: "HOOK_DB", env: { HOOK_DB: "nested/hooks.sqlite" }, cwd: root });
    assert.equal(fromEnv.pathSource, "environment");
    assert.equal(fromEnv.databasePath, join(root, "nested", "hooks.sqlite"));
    const defaulted = inspectDatabaseIdentity({ componentId: "lite", env: {}, cwd: root });
    assert.equal(defaulted.pathSource, "default");
    assert.equal(defaulted.databasePath, join(root, "data", "blackbird.db"));
    const injected = inspectDatabaseIdentity({ componentId: "ui", configuredPath: "./data/blackbird.db", pathSource: "injected", cwd: root });
    assert.equal(injected.pathSource, "injected");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("comparison exposes path and schema conflicts without merging stores", () => {
  const root = scratch("bbdb-identity-compare-");
  const firstPath = join(root, "first.sqlite");
  const secondPath = join(root, "second.sqlite");
  const first = openMigratedStore({ path: firstPath });
  first.close();
  const second = openMigratedStoreAtVersion(18, { path: secondPath });
  second.close();
  try {
    const comparison = compareDatabaseIdentities([
      inspectDatabaseIdentity({ componentId: "lite", configuredPath: firstPath }),
      inspectDatabaseIdentity({ componentId: "ui", configuredPath: secondPath }),
    ]);
    assert.equal(comparison.status, "FAIL");
    assert.equal(comparison.sameCanonicalPath, false);
    assert.equal(comparison.sameSchemaVersion, false);
    assert.deepEqual(comparison.conflicts, ["DATABASE_PATH_MISMATCH", "SCHEMA_VERSION_MISMATCH"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("schema-incomplete read-only databases remain explicitly blocked", () => {
  const root = scratch("bbdb-identity-corrupt-");
  const path = join(root, "corrupt.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES(18,'now');");
  db.close();
  // A valid but schema-incomplete database is blocked rather than reported healthy.
  try {
    const identity = inspectDatabaseIdentity({ componentId: "mcp", configuredPath: path });
    assert.equal(identity.status, "BLOCKED");
    assert.equal(identity.reason, "SCHEMA_OUTDATED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
