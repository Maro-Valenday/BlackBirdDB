import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("repository OpenCode config keeps the local MCP server and v2.0.27-compatible plugin directory form", () => {
  const path = resolve(process.cwd(), ".opencode", "opencode.jsonc");
  const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const mcp = (config["mcp"] as Record<string, unknown>)["servers"] as Record<string, unknown>;
  const bb = mcp["bb"] as Record<string, unknown>;
  assert.deepEqual(bb["command"], ["node", "./src/mcp/server.ts"]);
  assert.equal(bb["cwd"], ".");
  assert.deepEqual(config["plugin"], ["../src/plugin"]);
});
