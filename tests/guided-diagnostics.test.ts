import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openMigratedStore } from "./support/migrated-store.ts";
import { formatGuidedDiagnostics, runGuidedDiagnostics } from "../src/core/guided-diagnostics.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/^\/(?:[A-Za-z]):/u, (value) => value.slice(1));

test("guided diagnostics are read-only and report primary identity, registry and trace health", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-guided-diagnostics-"));
  const dbPath = join(root, "primary.sqlite");
  const store = openMigratedStore({ path: dbPath });
  store.close();
  try {
    const before = runGuidedDiagnostics({ root: repoRoot, dbPath, env: { BLACKBIRD_DB: dbPath, BLACKBIRD_BAE_PROVIDER: "local" } });
    assert.equal(before.readOnly, true);
    assert.equal(before.databaseComparison.sameCanonicalPath, true);
    assert.equal(before.checks.find((item) => item.id === "database.identity")?.status, "PASS");
    const registryCheck = before.checks.find((item) => item.id === "component.registry");
    assert.ok(registryCheck !== undefined);
    assert.ok(["PASS", "FAIL"].includes(registryCheck.status));
    assert.equal(before.checks.find((item) => item.id === "runtime.trace")?.status, "PASS");
    assert.equal(before.checks.find((item) => item.id === "bae.provider")?.status, "UNKNOWN");
    assert.match(formatGuidedDiagnostics(before), /codex\.hooks: UNKNOWN/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("guided diagnostics expose database mismatch and injected live probe statuses", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-guided-mismatch-"));
  const primary = join(root, "primary.sqlite");
  const sidecar = join(root, "sidecar.sqlite");
  const first = openMigratedStore({ path: primary });
  first.close();
  const second = openMigratedStore({ path: sidecar });
  second.close();
  try {
    const report = runGuidedDiagnostics({
      root,
      identities: [
        { ...runGuidedDiagnostics({ root, dbPath: primary }).identities[0], componentId: "mcp" },
        { ...runGuidedDiagnostics({ root, dbPath: sidecar }).identities[0], componentId: "bae" },
      ],
      mcp: { status: "PASS", reason: "MCP_PROBE_PASSED", evidence: { requestCount: 1 } },
      baeProvider: { status: "BLOCKED", reason: "PROVIDER_NOT_CONFIGURED" },
      codexHooks: { status: "UNKNOWN", reason: "TRUST_NOT_OBSERVABLE" },
    });
    assert.equal(report.databaseComparison.status, "FAIL");
    assert.equal(report.checks.find((item) => item.id === "mcp.connectivity")?.status, "PASS");
    assert.equal(report.checks.find((item) => item.id === "bae.provider")?.status, "BLOCKED");
    assert.ok(report.databaseComparison.conflicts.includes("DATABASE_PATH_MISMATCH"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("guided diagnostics preserves the UI override while resolving host components from BLACKBIRD_DB", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-guided-selector-mismatch-"));
  const primary = join(root, "primary.sqlite");
  const ui = join(root, "ui.sqlite");
  const first = openMigratedStore({ path: primary });
  first.close();
  const second = openMigratedStore({ path: ui });
  second.close();
  try {
    const report = runGuidedDiagnostics({ root, dbPath: ui, env: { BLACKBIRD_DB: primary } });
    const uiIdentity = report.identities.find((identity) => identity.componentId === "ui");
    const mcpIdentity = report.identities.find((identity) => identity.componentId === "mcp");
    assert.equal(uiIdentity?.databasePath, ui);
    assert.equal(mcpIdentity?.databasePath, primary);
    assert.equal(report.databaseComparison.status, "FAIL");
    assert.ok(report.databaseComparison.conflicts.includes("DATABASE_PATH_MISMATCH"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing database is blocked without creating or migrating it", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-guided-missing-"));
  const dbPath = join(root, "does-not-exist.sqlite");
  try {
    const report = runGuidedDiagnostics({ root, dbPath, env: { BLACKBIRD_DB: dbPath } });
    assert.equal(report.checks.find((item) => item.id === "core.health")?.status, "BLOCKED");
    assert.equal(report.checks.find((item) => item.id === "migration.status")?.status, "BLOCKED");
    assert.equal(report.checks.find((item) => item.id === "runtime.trace")?.status, "BLOCKED");
    assert.equal(report.identities.every((identity) => identity.exists === false), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("injected probe evidence is bounded and redacted before it enters the report", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-guided-redaction-"));
  try {
    const report = runGuidedDiagnostics({
      root: repoRoot,
      dbPath: join(root, "missing.sqlite"),
      mcp: {
        status: "PASS",
        reason: "probe",
        evidence: {
          authorization: "Bearer top-secret",
          sourceUrl: "https://example.test/private?token=top-secret",
          nested: { access_token: "secret", deep: { value: { tooDeep: "hidden" } } },
          long: "x".repeat(600),
        },
      },
    });
    const evidence = report.checks.find((item) => item.id === "mcp.connectivity")?.evidence as Record<string, unknown>;
    assert.equal(evidence.authorization, "[REDACTED]");
    assert.equal(evidence.sourceUrl, "[URL_REDACTED]");
    assert.deepEqual(evidence.nested, { access_token: "[REDACTED]", deep: { value: { tooDeep: "[TRUNCATED_DEPTH]" } } });
    assert.match(String(evidence.long), /\[TRUNCATED\]$/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
