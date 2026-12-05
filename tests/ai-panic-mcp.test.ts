import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openAiPanicStore } from "../src/core/ai-panic.ts";
import { callTool, listTools, type ToolContext } from "../src/mcp/tools.ts";

test("ai_panic is advertised and works through the existing MCP tool boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-mcp-"));
  const store = openAiPanicStore({ path: join(root, "control.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  const context: ToolContext = {
    db: () => { throw new Error("primary memory unavailable in this isolated MCP test"); },
    sessionId: null,
    defaultProject: "mcp-fixture",
    aiPanicStore: store,
  };
  try {
    const definition = listTools().find((tool) => tool.name === "ai_panic");
    assert.ok(definition);
    assert.deepEqual((definition.inputSchema.properties as Record<string, unknown>).operation, { type: "string", enum: ["analyze_prompt", "create_plan", "revise_plan", "get_plan", "get_agent_profile", "claim_task", "report_progress", "submit_result", "get_gate", "record_verdict", "finalize_task", "stats", "compile_context", "get_context", "context_stats", "append_evidence", "get_evidence", "list_evidence", "list_execution_events", "verify_evidence_status", "invalidate_evidence", "evidence_stats", "protocol", "validate_protocol", "outcome_stats", "orchestrate", "dispatch_task", "verify_task", "integrate_task", "cancel_task", "reconcile_task", "recover_tasks", "presence_register", "presence_touch", "presence_list", "presence_end", "event_publish", "event_feed", "claim_acquire", "claim_renew", "claim_release", "claim_inspect", "claim_conflicts", "handoff_offer", "handoff_list", "handoff_accept", "handoff_decline", "handoff_complete", "handoff_return"] });

    const analyzed = callTool("ai_panic", { operation: "analyze_prompt", prompt: "Implement an MCP task plan and test it.", project: "mcp-fixture" }, context);
    assert.equal(analyzed.isError, undefined);
    const analysis = analyzed.structuredContent as { analysis_id: string };
    assert.match(analysis.analysis_id, /^analysis_/u);

    const oversized = callTool("ai_panic", { operation: "analyze_prompt", prompt: "Reject oversized context.", project: "mcp-fixture", context_sources: { oversized: "x".repeat(20_001) } }, context);
    assert.equal(oversized.isError, true);
    assert.match(String((oversized.structuredContent as { error: { code: string } }).error.code), /ARG_INVALID/u);

    const rejected = callTool("ai_panic", { operation: "stats", project: "mcp-fixture", prompt: "not applicable" }, context);
    assert.equal(rejected.isError, true);
    assert.match(String((rejected.structuredContent as { error: { code: string } }).error.code), /AI_PANIC_ARGUMENT_NOT_APPLICABLE/u);

    const profile = callTool("ai_panic", { operation: "get_agent_profile", agent_id: "bbdb.overseer.v1" }, context);
    assert.equal(profile.isError, undefined);
    assert.equal((profile.structuredContent as { agent_id: string }).agent_id, "bbdb.overseer.v1");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ai_panic revise_plan replaces an active graph through MCP", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-revise-mcp-"));
  const store = openAiPanicStore({ path: join(root, "control.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  const context: ToolContext = {
    db: () => { throw new Error("primary memory unavailable in this isolated MCP test"); },
    sessionId: null,
    defaultProject: "mcp-revise-fixture",
    aiPanicStore: store,
  };
  try {
    const first = callTool("ai_panic", { operation: "analyze_prompt", prompt: "Implement the initial task graph.", project: "mcp-revise-fixture" }, context);
    const second = callTool("ai_panic", { operation: "analyze_prompt", prompt: "Revise the task graph after a new dependency is discovered.", project: "mcp-revise-fixture" }, context);
    const firstAnalysis = first.structuredContent as { analysis_id: string };
    const secondAnalysis = second.structuredContent as { analysis_id: string };
    const created = callTool("ai_panic", { operation: "create_plan", analysis_id: firstAnalysis.analysis_id, project: "mcp-revise-fixture" }, context).structuredContent as { plan_id: string };
    const revised = callTool("ai_panic", { operation: "revise_plan", plan_id: created.plan_id, analysis_id: secondAnalysis.analysis_id, project: "mcp-revise-fixture", reason: "new dependency discovered", idempotency_key: "revise-once" }, context).structuredContent as Record<string, unknown>;
    assert.equal(revised.supersedes_plan_id, created.plan_id);
    const repeated = callTool("ai_panic", { operation: "revise_plan", plan_id: created.plan_id, analysis_id: secondAnalysis.analysis_id, project: "mcp-revise-fixture", reason: "ignored by idempotency", idempotency_key: "revise-once" }, context).structuredContent as Record<string, unknown>;
    assert.deepEqual(repeated, revised);
    const old = callTool("ai_panic", { operation: "get_plan", plan_id: created.plan_id, project: "mcp-revise-fixture" }, context).structuredContent as { status: string };
    assert.equal(old.status, "CANCELLED");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ai_panic analyze_prompt preserves an exact implementation file scope through MCP", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-file-scope-mcp-"));
  const store = openAiPanicStore({ path: join(root, "control.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  const context: ToolContext = {
    db: () => { throw new Error("primary memory unavailable in this isolated MCP test"); },
    sessionId: null,
    defaultProject: "mcp-file-scope-fixture",
    aiPanicStore: store,
  };
  try {
    const analyzed = callTool("ai_panic", {
      operation: "analyze_prompt",
      project: "mcp-file-scope-fixture",
      prompt: "Create one bounded artifact and verify it.",
      file_scope: ["src/artifacts/overseer-runtime.txt"],
    }, context);
    assert.equal(analyzed.isError, undefined);
    const analysis = (analyzed.structuredContent as { analysis: { task_graph: Array<Record<string, unknown>> } }).analysis;
    const implementation = analysis.task_graph.find((task) => task.id === "implementation");
    assert.ok(implementation);
    assert.deepEqual(implementation.file_scope, ["src/artifacts/overseer-runtime.txt"]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

