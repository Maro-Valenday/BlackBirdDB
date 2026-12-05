import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { ensureTemporalKnowledgeSchema, queryTemporalKnowledge } from "../src/core/temporal-knowledge.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";

test("Error Memory produces a candidate temporal event and non-causal Codebase Map relation", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-temporal-error-memory-"));
  const root = join(directory, "project");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "target.ts"), "export function target() { return 1; }\n", "utf8");
  const store = openMigratedStore({ path: join(directory, "blackbird.db") });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  ensureTemporalKnowledgeSchema(store.db);
  refreshCodebaseMap(root);

  const context: ToolContext = {
    db: () => store.db,
    sessionId: "temporal-error-session",
    trustedHostSessionId: "temporal-error-session",
    root,
    defaultProject: "temporal-error-project",
    now: () => new Date("2026-11-06T09:00:00.000Z"),
  };
  const result = callTool("error_memory", {
    operation: "save",
    project: "temporal-error-project",
    symptoms: ["target function returned an invalid value"],
    error_code: "TARGET_INVALID",
    codebase_root: root,
    code_refs: [{ path: "src/target.ts", symbol: "target" }],
  }, context);
  assert.equal(result.isError, undefined, result.content[0]?.text ?? "Error Memory call failed");
  const saved = result.structuredContent as { id: string; created: boolean };
  assert.equal(saved.created, true);

  const knowledge = queryTemporalKnowledge(store.db, {
    project: "temporal-error-project", root, session: "temporal-error-session",
    entityId: `record:${saved.id}`, includeHistory: true,
  });
  const occurrence = knowledge.events.find((row) => row.event_type === "ERROR_OCCURRED");
  assert.ok(occurrence);
  assert.equal(occurrence.valid_at, null);
  assert.equal(occurrence.observed_at, "2026-11-06T09:00:00.000Z");
  assert.equal(occurrence.time_basis, "OBSERVED");
  assert.equal(occurrence.evidence_state, "CANDIDATE");
  assert.equal((JSON.parse(String(occurrence.payload_json)) as { errorCode: string }).errorCode, "TARGET_INVALID");

  const reference = knowledge.relations.find((row) => row.relation_type === "RELATED_TO");
  assert.ok(reference);
  assert.equal(reference.to_entity, "code-reference:src/target.ts#target");
  assert.equal(reference.evidence_state, "CANDIDATE");
  assert.equal(knowledge.relations.some((row) => ["CAUSES", "CAUSED_BY", "RESULTED_IN"].includes(String(row.relation_type))), false);

  const duplicate = callTool("error_memory", {
    operation: "save",
    project: "temporal-error-project",
    symptoms: ["target function returned an invalid value"],
    error_code: "TARGET_INVALID",
    codebase_root: root,
    code_refs: [{ path: "src/target.ts", symbol: "target" }],
  }, context);
  assert.equal(duplicate.isError, undefined);
  assert.equal((duplicate.structuredContent as { created: boolean }).created, false);
  assert.equal(queryTemporalKnowledge(store.db, {
    project: "temporal-error-project", root, session: "temporal-error-session", entityId: `record:${saved.id}`, includeHistory: true,
  }).events.filter((row) => row.event_type === "ERROR_OCCURRED").length, 1);
});
