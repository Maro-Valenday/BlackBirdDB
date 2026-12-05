import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  deriveCoordinationProjectIdentity,
  listCoordinationSessions,
  readCoordinationEvents,
  registerCoordinationSession,
} from "../src/core/coordination-control-plane.ts";
import { openCoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "bbdb-coordination-plane-"));
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function codeIs(code: string) {
  return (error: unknown): boolean => error instanceof Error && "code" in error && error.code === code;
}

test("requires an explicit sidecar path and never opens or changes the primary DB", () => {
  const dir = tempDir();
  try {
    const primaryPath = join(dir, "blackbird.db");
    const sentinel = Buffer.from("primary-db-must-not-be-opened");
    writeFileSync(primaryPath, sentinel);

    assert.throws(
      () => openCoordinationPlaneStore({ env: { BLACKBIRD_DB: primaryPath }, cwd: dir }),
      codeIs("COORDINATION_DB_NOT_CONFIGURED"),
    );
    assert.deepEqual(readFileSync(primaryPath), sentinel);
    assert.equal(existsSync(join(dir, "data", "blackbird.db")), false);
  } finally {
    cleanup(dir);
  }
});

test("resolves the configured relative path and bootstraps the isolated schema with WAL and busy timeout", () => {
  const dir = tempDir();
  const root = join(dir, "project");
  mkdirSync(root);
  const sidecarPath = join(dir, "coordination.db");
  const store = openCoordinationPlaneStore({
    env: { BLACKBIRD_DB: join(dir, "blackbird.db"), BLACKBIRD_COORDINATION_DB: "coordination.db" },
    cwd: dir,
    busyTimeoutMs: 1_234,
  });
  try {
    assert.equal(store.path, resolve(sidecarPath));
    assert.equal(existsSync(join(dir, "blackbird.db")), false);
    assert.equal(String((store.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase(), "wal");
    assert.equal(Number((store.db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous), 2);
    assert.equal(Number((store.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout), 1_234);
    assert.equal(Number((store.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys), 1);
    for (const table of ["coordination_projects", "coordination_sessions", "coordination_tasks", "coordination_events"]) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
    }

    const identity = deriveCoordinationProjectIdentity(root, "isolated-project");
    registerCoordinationSession(store.db, identity, { session_id: "persisted-session" }, new Date("2026-11-10T00:00:00.000Z"));
    assert.equal(store.isOpen(), true);
  } finally {
    store.close();
    cleanup(dir);
  }
});

test("persists registered coordination state across close and reopen", () => {
  const dir = tempDir();
  const dbPath = join(dir, "coordination.db");
  const root = join(dir, "project");
  const env = { BLACKBIRD_DB: join(dir, "blackbird.db"), BLACKBIRD_COORDINATION_DB: dbPath };
  try {
    mkdirSync(root);
    const identity = deriveCoordinationProjectIdentity(root, "persisted-project");
    const registeredAt = new Date("2026-11-10T00:00:00.000Z");
    const first = openCoordinationPlaneStore({ env, cwd: dir });
    registerCoordinationSession(first.db, identity, { session_id: "durable-session" }, registeredAt);
    first.close();
    assert.equal(first.isOpen(), false);

    const second = openCoordinationPlaneStore({ env, cwd: dir });
    try {
      assert.equal(listCoordinationSessions(second.db, { project_id: identity.project_id }, registeredAt)[0]?.session_id, "durable-session");
      const events = readCoordinationEvents(second.db, { project_id: identity.project_id, now: registeredAt });
      assert.equal(events.length, 1);
      assert.equal(events[0]?.event_type, "SESSION_REGISTERED");
    } finally {
      second.close();
    }
  } finally {
    cleanup(dir);
  }
});

test("rejects the primary database path before opening or changing it", () => {
  const dir = tempDir();
  try {
    const primaryPath = join(dir, "blackbird.db");
    const sentinel = Buffer.from("do-not-open-primary-as-coordination");
    writeFileSync(primaryPath, sentinel);
    assert.throws(
      () => openCoordinationPlaneStore({
        env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: primaryPath },
        cwd: dir,
      }),
      codeIs("COORDINATION_DB_MUST_BE_SEPARATE"),
    );
    assert.deepEqual(readFileSync(primaryPath), sentinel);
  } finally {
    cleanup(dir);
  }
});

test("rejects a symlink alias of the primary database when symlinks are available", (t) => {
  const dir = tempDir();
  try {
    const primaryPath = join(dir, "blackbird.db");
    const aliasPath = join(dir, "coordination-link.db");
    const sentinel = Buffer.from("primary-file");
    writeFileSync(primaryPath, sentinel);
    try {
      symlinkSync(primaryPath, aliasPath, "file");
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(code)) {
        t.skip(`file symlinks are unavailable: ${code}`);
        return;
      }
      throw error;
    }

    assert.throws(
      () => openCoordinationPlaneStore({
        env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: aliasPath },
        cwd: dir,
      }),
      codeIs("COORDINATION_DB_MUST_BE_SEPARATE"),
    );
    assert.deepEqual(readFileSync(primaryPath), sentinel);
  } finally {
    cleanup(dir);
  }
});

test("rejects a dangling symlink to the primary path before SQLite can create it", (t) => {
  const dir = tempDir();
  try {
    const primaryPath = join(dir, "blackbird.db");
    const aliasPath = join(dir, "coordination-link.db");
    try {
      symlinkSync(primaryPath, aliasPath, "file");
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(code)) {
        t.skip(`file symlinks are unavailable: ${code}`);
        return;
      }
      throw error;
    }

    assert.throws(
      () => openCoordinationPlaneStore({
        env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: aliasPath },
        cwd: dir,
      }),
      codeIs("COORDINATION_DB_MUST_BE_SEPARATE"),
    );
    assert.equal(existsSync(primaryPath), false, "the primary database must not be created through the alias");
  } finally {
    cleanup(dir);
  }
});

test("reports unavailable storage without creating missing parent directories", () => {
  const dir = tempDir();
  const missingParent = join(dir, "missing", "coordination.db");
  try {
    assert.throws(
      () => openCoordinationPlaneStore({
        env: { BLACKBIRD_DB: join(dir, "blackbird.db"), BLACKBIRD_COORDINATION_DB: missingParent },
        cwd: dir,
      }),
      codeIs("COORDINATION_STORE_UNAVAILABLE"),
    );
    assert.equal(existsSync(join(dir, "missing")), false);
    assert.equal(existsSync(join(dir, "blackbird.db")), false);
  } finally {
    cleanup(dir);
  }
});
