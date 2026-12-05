import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { callTool, type ToolResult } from "../src/mcp/tools.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

function valueOf(result: ToolResult): Record<string, unknown> {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as Record<string, unknown>;
}

test("MCP coordination defaults to the migrated primary when no mode flag is set", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-mcp-single-sqlite-"));
  const primaryPath = join(dir, "blackbird.db");
  const sidecarPath = join(dir, "legacy-coordination.db");
  const primary = openMigratedStore({ path: primaryPath });
  const previous = {
    BLACKBIRD_DB: process.env.BLACKBIRD_DB,
    BLACKBIRD_COORDINATION_DB: process.env.BLACKBIRD_COORDINATION_DB,
    BBDB_COORDINATION_USE_PRIMARY: process.env.BBDB_COORDINATION_USE_PRIMARY,
  };
  try {
    process.env.BLACKBIRD_DB = primaryPath;
    process.env.BLACKBIRD_COORDINATION_DB = sidecarPath;
    delete process.env.BBDB_COORDINATION_USE_PRIMARY;
    const result = callTool("coordination", { operation: "register_session" }, {
      db: () => primary.db,
      sessionId: null,
      coordinationSessionId: "mcp-primary-session",
      coordinationPlaneSessionId: "mcp-primary-session",
      root: dir,
      defaultProject: "single-store-project",
    });
    const body = valueOf(result);
    assert.equal((body["session"] as Record<string, unknown>)["session_id"], "mcp-primary-session");
    assert.equal(primary.db.prepare("SELECT count(*) AS count FROM coordination_sessions WHERE session_id=?").get("mcp-primary-session")?.count, 1);
    assert.equal(existsSync(sidecarPath), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    primary.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
