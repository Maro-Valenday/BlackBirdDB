import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { guardDiagnosticPath } from "../src/core/diagnostic-isolation.ts";
import { createObservabilityRecorder } from "../src/core/observability.ts";
import { openStore } from "../src/core/store.ts";
import { inspectDatabaseIdentity } from "../src/core/database-identity.ts";
import { BaeRuntimeLock } from "../src/core/bae-runtime-lock.ts";
import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { createServer } from "../src/mcp/server.ts";

function profile(root: string, production: string, extra: Record<string, string | undefined> = {}) {
  return { BBDB_DIAGNOSTIC_MODE: "true", BBDB_DIAGNOSTIC_ROOT: root, BBDB_DIAGNOSTIC_PRODUCTION_DB: production, ...extra };
}

test("diagnostic profile fails closed when root or path is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-missing-"));
  try {
    assert.throws(() => guardDiagnosticPath({ env: { BBDB_DIAGNOSTIC_MODE: "true" }, path: join(root, "db.sqlite") }), /DIAGNOSTIC_PROFILE_INCOMPLETE/);
    assert.throws(() => guardDiagnosticPath({ env: profile(join(root, "missing"), join(root, "prod.sqlite")), path: join(root, "db.sqlite") }), /DIAGNOSTIC_ROOT_UNKNOWN/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("partial diagnostic markers do not fall back to the production default", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-partial-"));
  try {
    assert.equal(guardDiagnosticPath({ env: { BBDB_DIAGNOSTIC_MODE: "false" }, path: join(root, "db.sqlite") }), null);
    assert.throws(() => guardDiagnosticPath({ env: { BBDB_DIAGNOSTIC_ROOT: root }, path: join(root, "db.sqlite") }), /DIAGNOSTIC_PROFILE_INCOMPLETE/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("diagnostic profile rejects production and outside paths but allows disposable child", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-paths-"));
  const outside = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-outside-"));
  const production = join(root, "production.sqlite");
  try {
    writeFileSync(production, "sqlite-placeholder");
    assert.throws(() => guardDiagnosticPath({ env: profile(root, production), path: production }), /DIAGNOSTIC_PRODUCTION_PATH|DIAGNOSTIC_PRODUCTION_IDENTITY/);
    assert.throws(() => guardDiagnosticPath({ env: profile(root, production), path: join(outside, "db.sqlite") }), /DIAGNOSTIC_PATH_OUTSIDE_ROOT/);
    const child = guardDiagnosticPath({ env: profile(root, production), path: join(root, "disposable", "db.sqlite") });
    assert.equal(child?.root, root);
    const distinct = join(root, "distinct.sqlite");
    writeFileSync(distinct, "different-file");
    assert.equal(guardDiagnosticPath({ env: profile(root, production), path: distinct })?.path, distinct);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("diagnostic profile rejects symlink escape when supported", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-reparse-"));
  const outside = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-reparse-outside-"));
  try {
    const link = join(root, "escape");
    try { symlinkSync(outside, link, "junction"); } catch { return; }
    assert.throws(() => guardDiagnosticPath({ env: profile(root, join(root, "production.sqlite")), path: join(link, "db.sqlite") }), /DIAGNOSTIC_REPARSE_ESCAPE|DIAGNOSTIC_PATH_OUTSIDE_ROOT/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("store and observability paths are guarded and diagnostic readonly sets query_only", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-runtime-"));
  const production = join(root, "production.sqlite");
  const dbPath = join(root, "db.sqlite");
  const obsPath = join(root, "observability.sqlite");
  const outside = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-runtime-outside-"));
  const env = profile(root, production);
  try {
    const store = openStore({ path: dbPath, env, schemaCheck: "skip" });
    store.close();
    const readonly = openStore({ path: dbPath, env, readonly: true, schemaCheck: "skip" });
    assert.equal(Number((readonly.db.prepare("PRAGMA query_only").get() as Record<string, unknown>).query_only), 1);
    readonly.close();
    const recorder = createObservabilityRecorder({ enabled: true, path: obsPath, env });
    assert.ok(recorder);
    recorder.close();
    assert.throws(() => createObservabilityRecorder({ enabled: true, path: join(outside, "outside.sqlite"), env }), /DIAGNOSTIC_PATH_OUTSIDE_ROOT/);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("identity inspection and BAE runtime lock fail closed for unsafe diagnostic paths", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-secondary-"));
  const outside = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-secondary-outside-"));
  const production = join(root, "production.sqlite");
  const env = profile(root, production);
  const previous = { ...process.env };
  try {
    const identity = inspectDatabaseIdentity({ componentId: "explicit", configuredPath: join(outside, "outside.sqlite"), env, cwd: root, readOnly: true });
    assert.equal(identity.status, "BLOCKED");
    Object.assign(process.env, env);
    assert.throws(() => BaeRuntimeLock.status(join(outside, "state.sqlite")), /DIAGNOSTIC_PATH_OUTSIDE_ROOT/);
  } finally {
    for (const key of ["BBDB_DIAGNOSTIC_MODE", "BBDB_DIAGNOSTIC_ROOT", "BBDB_DIAGNOSTIC_PRODUCTION_DB"]) delete process.env[key];
    for (const [key, value] of Object.entries(previous)) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("programmatic Codex hook rejects a production path in diagnostic mode before opening it", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-hook-"));
  const productionRoot = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-hook-production-"));
  const production = join(productionRoot, "production.sqlite");
  try {
    const result = runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "diagnostic-session", source: "startup" }, {
      ...profile(root, production),
      BLACKBIRD_DB: production,
    });
    assert.equal(result, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(productionRoot, { recursive: true, force: true });
  }
});

test("MCP createServer rejects an injected production store under diagnostic profile", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-mcp-"));
  const productionRoot = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-mcp-production-"));
  const production = join(productionRoot, "production.sqlite");
  const previous = { ...process.env };
  let closed = false;
  try {
    Object.assign(process.env, { ...profile(root, production), BLACKBIRD_DB: join(root, "disposable.sqlite"), BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS: "true", BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES: "false" });
    const fakeStore = {
      path: production,
      readonly: false,
      db: {} as never,
      isOpen: () => true,
      close: () => { closed = true; },
    };
    const server = createServer({ openStore: () => fakeStore, defaultProject: "diagnostic-test", log: () => {} });
    const response = server.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "diagnostic" } },
    }));
    assert.match(response ?? "", /DIAGNOSTIC_PRODUCTION_PATH|STORE_UNAVAILABLE/u);
    assert.equal(closed, true);
    server.close();
  } finally {
    for (const key of ["BBDB_DIAGNOSTIC_MODE", "BBDB_DIAGNOSTIC_ROOT", "BBDB_DIAGNOSTIC_PRODUCTION_DB", "BLACKBIRD_DB"]) delete process.env[key];
    for (const [key, value] of Object.entries(previous)) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
    rmSync(productionRoot, { recursive: true, force: true });
  }
});

test("strict diagnostic profile rejects custom openers before invocation and blocks auxiliary stores", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-strict-"));
  const productionRoot = mkdtempSync(join(tmpdir(), "bbdb-diagnostic-strict-production-"));
  const production = join(productionRoot, "production.sqlite");
  const previous = { ...process.env };
  let invoked = false;
  try {
    Object.assign(process.env, { ...profile(root, production), BLACKBIRD_DB: join(root, "disposable.sqlite"), BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS: "false", BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES: "false" });
    assert.throws(() => createServer({ openStore: () => { invoked = true; throw new Error("must not invoke"); } }), /DIAGNOSTIC_INJECTED_OPENER_NOT_ATTESTED/u);
    assert.equal(invoked, false);

    Object.assign(process.env, { BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS: "true" });
    const fakeStore = { path: join(root, "disposable.sqlite"), readonly: false, db: {} as never, isOpen: () => true, close: () => {} };
    const server = createServer({ openStore: () => fakeStore, defaultProject: "diagnostic-test", log: () => {} });
    const response = server.handleLine(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "coordination", arguments: { operation: "list_sessions", project_root: root } },
    }));
    assert.match(response ?? "", /DIAGNOSTIC_AUXILIARY_STORE_BLOCKED|STORE_UNAVAILABLE/u);
    server.close();
  } finally {
    for (const key of ["BBDB_DIAGNOSTIC_MODE", "BBDB_DIAGNOSTIC_ROOT", "BBDB_DIAGNOSTIC_PRODUCTION_DB", "BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS", "BLACKBIRD_DB"]) delete process.env[key];
    for (const [key, value] of Object.entries(previous)) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
    rmSync(productionRoot, { recursive: true, force: true });
  }
});
