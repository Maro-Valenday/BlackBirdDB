import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openAiPanicStore } from "../src/core/ai-panic.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { createServer } from "../src/mcp/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("unified Core mode permits Experience and AI Panic tables in primary SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-single-core-"));
  const primaryPath = join(dir, "primary.sqlite");
  const env = { BLACKBIRD_DB: primaryPath };
  const primary = openMigratedStore({ path: primaryPath });
  const experience = openExperienceStore({ path: primaryPath, env, cwd: dir, allowPrimary: true });
  const panic = openAiPanicStore({ path: primaryPath, env, cwd: dir, allowPrimary: true });
  try {
    assert.equal(experience.path, primaryPath);
    assert.equal(panic.path, primaryPath);
    for (const table of ["experience_meta", "experience_precedents", "ai_panic_meta", "ai_panic_plans"]) {
      assert.equal(Number(primary.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(table)?.n), 1, table);
    }
  } finally {
    panic.close();
    experience.close();
    primary.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP default subsystem openers follow an injected primary store path", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-single-core-server-"));
  const primaryPath = join(dir, "injected-primary.sqlite");
  const primary = openMigratedStore({ path: primaryPath });
  const server = createServer({ openStore: () => primary, defaultProject: "single-core-test", root: dir, log: () => undefined });
  const call = (name: string, args: Record<string, unknown>): void => {
    const response = JSON.parse(server.handleLine(JSON.stringify({
      jsonrpc: "2.0", id: Math.random(), method: "tools/call", params: { name, arguments: args },
    })) ?? "{}");
    assert.equal(response.result?.isError, undefined, JSON.stringify(response));
  };
  try {
    call("codebase_experience", { operation: "stats" });
    call("ai_panic", { operation: "stats" });
    for (const table of ["experience_meta", "ai_panic_meta"]) {
      assert.equal(Number(primary.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(table)?.n), 1, table);
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unified primary store may live below the indexed root only at the exact configured path", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-single-core-root-"));
  const primaryPath = join(dir, "data", "blackbird.db");
  const env = { BLACKBIRD_DB: primaryPath };
  const primary = openMigratedStore({ path: primaryPath });
  try {
    const experience = openExperienceStore({ path: primaryPath, env, cwd: dir, root: dir, allowPrimary: true });
    experience.close();
    assert.throws(
      () => openExperienceStore({ path: join(dir, "data", "other.sqlite"), env, cwd: dir, root: dir, allowPrimary: true }),
      (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_DB_IN_PROJECT",
    );
  } finally {
    primary.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

