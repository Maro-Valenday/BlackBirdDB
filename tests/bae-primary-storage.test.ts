import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openBaeStore } from "../src/core/autonomous-engineer.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("BAE uses migrated primary storage by explicit opt-in without creating a sidecar", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-primary-"));
  const path = join(root, "primary.sqlite");
  const migrated = openMigratedStore({ path });
  migrated.close();
  try {
    const bae = openBaeStore({ path, env: { BLACKBIRD_DB: path }, cwd: root, allowPrimary: true });
    const task = bae.enqueue("primary-project", { title: "inspect", goal: "verify primary BAE state" }, { mode: "observe", maxSteps: 1, maxModelCalls: 1 });
    assert.equal(bae.getTask(task.taskId).project, "primary-project");
    bae.close();
    const reopened = openMigratedStore({ path });
    try {
      assert.equal(Number((reopened.db.prepare("SELECT COUNT(*) AS count FROM bae_tasks").get() as { count: number }).count), 1);
    } finally {
      reopened.close();
    }
    assert.equal(existsSync(join(root, "data", "blackbird-bae.sqlite")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE keeps explicit sidecar storage available for compatibility fixtures", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-sidecar-"));
  const primary = join(root, "primary.sqlite");
  const sidecar = join(root, "bae.sqlite");
  const migrated = openMigratedStore({ path: primary });
  migrated.close();
  try {
    const bae = openBaeStore({ path: sidecar, env: { BLACKBIRD_DB: primary }, cwd: root });
    assert.equal(bae.path, sidecar);
    bae.close();
    assert.equal(existsSync(sidecar), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE rejects a hard-link alias of the primary before schema writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-primary-hard-link-"));
  const primary = join(root, "primary.sqlite");
  const alias = join(root, "alias.sqlite");
  const migrated = openMigratedStore({ path: primary });
  migrated.close();
  try {
    try { linkSync(primary, alias); }
    catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (["EPERM", "EACCES", "ENOTSUP", "EXDEV"].includes(code)) { t.skip(`hard links unavailable: ${code}`); return; }
      throw error;
    }
    assert.throws(
      () => openBaeStore({ path: alias, env: { BLACKBIRD_DB: primary }, cwd: root, allowPrimary: true }),
      (error: unknown) => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "BAE_DB_PRIMARY_ALIAS_FORBIDDEN",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

