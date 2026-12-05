import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deriveCoordinationProjectIdentity, registerCoordinationSession } from "../src/core/coordination-control-plane.ts";
import { openCoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { migrate, openStore } from "../src/core/store.ts";

function primaryFixture(dir: string): string {
  const primaryPath = join(dir, "blackbird.db");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  try { migrate(primary.db); } finally { primary.close(); }
  return primaryPath;
}

test("legacy AI Panic storage stays on primary while Coordination Core uses its separate sidecar", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-retired-sidecar-"));
  const primaryPath = primaryFixture(dir);
  const sidecarPath = join(dir, "coordination.db");
  const legacy = openCoordinationStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: sidecarPath },
    cwd: dir,
  });
  const coordination = openCoordinationPlaneStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: sidecarPath },
    cwd: dir,
  });
  try {
    assert.equal(legacy.path, primaryPath);
    assert.equal(coordination.path, sidecarPath);
    assert.notEqual(coordination.path, primaryPath);
    assert.equal(existsSync(sidecarPath), true);
    assert.ok(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_events'").get());
    const root = join(dir, "project");
    mkdirSync(root, { recursive: true });
    const identity = deriveCoordinationProjectIdentity(root, "sidecar-project");
    registerCoordinationSession(coordination.db, identity, { session_id: "sidecar-session" });
    assert.notEqual(coordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='sidecar-session'").get(), undefined);
    assert.equal(legacy.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='sidecar-session'").get(), undefined);
  } finally {
    coordination.close();
    legacy.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("relative BLACKBIRD_DB resolves against cwd for coordination", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-relative-primary-"));
  const primaryPath = primaryFixture(dir);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: "blackbird.db" }, cwd: dir });
  try {
    assert.equal(coordination.path, primaryPath);
  } finally {
    coordination.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("coordination refuses to create an invalid primary path instead of opening the legacy sidecar", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-invalid-primary-"));
  const missingPrimary = join(dir, "missing.db");
  const legacyPath = join(dir, "coordination.db");
  try {
    assert.throws(
      () => openCoordinationStore({ env: { BLACKBIRD_DB: missingPrimary, BLACKBIRD_COORDINATION_DB: legacyPath }, cwd: dir }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "COORDINATION_STORE_UNAVAILABLE",
    );
    assert.equal(existsSync(missingPrimary), false);
    assert.equal(existsSync(legacyPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an identical legacy coordination path is harmless because the primary file remains canonical", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-same-path-"));
  const primaryPath = primaryFixture(dir);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: primaryPath }, cwd: dir });
  try {
    assert.equal(coordination.path, primaryPath);
  } finally {
    coordination.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
