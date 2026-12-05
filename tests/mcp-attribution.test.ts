import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openExperienceStore } from "../src/core/experience.ts";
import { createServer } from "../src/mcp/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

function call(server: ReturnType<typeof createServer>, id: number, operation: string, args: Record<string, unknown>, traceId: string): void {
  const line = server.handleLine(JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "codebase_experience", arguments: { operation, ...args }, _meta: { trace_id: traceId } },
  }));
  assert.notEqual(line, null);
}

test("codebase experience runtime handlers retain source-grounded component attribution", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-attribution-"));
  const dataRoot = mkdtempSync(join(tmpdir(), "bbdb-mcp-attribution-data-"));
  const primary = openMigratedStore({ path: join(root, "blackbird.db") });
  const experience = openExperienceStore({ path: join(dataRoot, "experience.sqlite"), root });
  const server = createServer({
    openStore: () => primary,
    openExperienceStore: () => experience,
    defaultProject: "attribution-test",
    log: () => {},
  });
  t.after(() => {
    server.close();
    if (primary.isOpen()) primary.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  });

  call(server, 1, "brain_policy", { scope: "GLOBAL", project: "attribution-test" }, "trace-brain");
  call(server, 2, "skill_stats", { project: "attribution-test" }, "trace-skill");
  call(server, 3, "collective_inspect", { collective_id: "missing" }, "trace-collective");

  const rows = primary.db.prepare("SELECT trace_id, component_id FROM runtime_trace_events WHERE trace_id IN (?, ?, ?) AND component_id <> 'integration.mcp'").all("trace-brain", "trace-skill", "trace-collective") as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.trace_id === "trace-brain")?.component_id, "intelligence.experience-brain");
  assert.equal(rows.find((row) => row.trace_id === "trace-skill")?.component_id, "intelligence.procedural-skills");
  assert.equal(rows.find((row) => row.trace_id === "trace-collective")?.component_id, "intelligence.collective");
});
