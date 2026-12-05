import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  analyzePrompt,
  appendLedgerRecord,
  compilePlanContext,
  contextComponentStats,
  createPlan,
  evidenceComponentStats,
  getAgentProfile,
  invalidateLedgerRecord,
  openAiPanicStore,
  orchestrationForPlan,
  outcomeAnalytics,
  protocolInfo,
  readContext,
  saveAnalysis,
  validateProtocol,
  verifyLedgerRecord,
} from "../src/core/ai-panic.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";

function fixture(): { root: string; store: ReturnType<typeof openAiPanicStore> } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-v2-"));
  return { root, store: openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root }) };
}

test("Context Compiler creates a bounded task package and preserves provenance", () => {
  const fx = fixture();
  try {
    const analysis = analyzePrompt({
      prompt: "Research and implement a tested TypeScript change.",
      project: "v2-project",
      context_sources: {
        engineering_invariants: { catalog_version: "v1", applicable: ["BBDB-AI-PANIC-001"] },
        codebase_map: { changed_file_candidates: [{ path: "src/feature.ts", type: "source", name: "feature" }], related_tests: [{ path: "tests/feature.test.ts", source_path: "src/feature.ts" }] },
        error_memory: { results: [{ id: "error-1", state: "VERIFIED", cause: "bounded transaction" }] },
        experience: { search: { candidates: [{ id: "precedent-1", freshness: "current" }, { id: "precedent-2" }, { id: "precedent-3" }, { id: "precedent-4" }] } },
      },
    });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v2-project" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const compiled = compilePlanContext(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), project: "v2-project", max_bytes: 6000 });
    assert.match(String(compiled.context_id), /^context_/u);
    assert.equal(compiled.plan_revision, 1);
    assert.equal(compiled.freshness, "UNVERIFIED");
    assert.ok(Number((compiled.token_budget_estimate as Record<string, unknown>).payload_bytes) > 0);
    const packageOnly = { ...compiled };
    delete packageOnly.cache_hit;
    assert.equal(Number((compiled.token_budget_estimate as Record<string, unknown>).payload_bytes), Buffer.byteLength(JSON.stringify(packageOnly), "utf8"));
    assert.equal((compiled.code_precedents as unknown[]).length <= 3, true);
    assert.equal(typeof ((compiled.relevant_files[0] as Record<string, unknown> | undefined)?.provenance), "object");
    const read = readContext(fx.store, { context_id: String(compiled.context_id), project: "v2-project" });
    assert.equal(read.valid, false);
    assert.equal((contextComponentStats(fx.store, "v2-project").packages as number), 1);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Context Compiler does not present an unverifiable map as current", () => {
  const fx = fixture();
  try {
    const analysis = analyzePrompt({ prompt: "Implement a bounded change.", project: "freshness-project" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "freshness-project" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const compiled = compilePlanContext(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), project: "freshness-project", root: join(fx.root, "missing-project") });
    const read = readContext(fx.store, { context_id: String(compiled.context_id), project: "freshness-project", root: join(fx.root, "missing-project") });
    assert.equal(read.freshness, "UNVERIFIED");
    assert.equal(read.valid, false);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Evidence Ledger deduplicates claims and keeps invalidation history", () => {
  const fx = fixture();
  try {
    const first = appendLedgerRecord(fx.store, { project: "ledger-project", revision: 1, event_type: "worker_message", category: "CLAIMED", source: "worker-1", result: { summary: "done" }, dedupe_key: "same-event" });
    const repeated = appendLedgerRecord(fx.store, { project: "ledger-project", revision: 1, event_type: "worker_message", category: "CLAIMED", source: "worker-1", result: { summary: "different text is ignored" }, dedupe_key: "same-event" });
    assert.equal(repeated.deduplicated, true);
    assert.equal(repeated.evidence_id, first.evidence_id);
    assert.equal(verifyLedgerRecord(fx.store, { evidence_id: String(first.evidence_id), project: "ledger-project", current_revision: 1 }).valid, true);
    const invalidated = invalidateLedgerRecord(fx.store, { evidence_id: String(first.evidence_id), project: "ledger-project", reason: "new revision superseded the claim", revision: 2 });
    assert.equal(invalidated.invalidated, true);
    const status = verifyLedgerRecord(fx.store, { evidence_id: String(first.evidence_id), project: "ledger-project", current_revision: 2 });
    assert.equal(status.valid, false);
    assert.equal((status.history as unknown[]).length, 1);
    assert.equal((evidenceComponentStats(fx.store, "ledger-project").evidence as number), 1);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("Universal protocol validates compatible contracts and rejects critical statuses", () => {
  const descriptor = protocolInfo();
  assert.equal(descriptor.provider_neutral, true);
  const valid = validateProtocol("task", { schema_version: "1.0.0", task_id: "t1", plan_id: "p1", goal: "do work", deliverables: [], acceptance_criteria: [], constraints: [], dependencies: [], file_scope: [], status: "READY", revision: 1 });
  assert.equal(valid.valid, true);
  assert.match(String(valid.hash), /^[a-f0-9]{64}$/u);
  const invalid = validateProtocol("task", { schema_version: "1.0.0", task_id: "t1", plan_id: "p1", goal: "do work", deliverables: [], acceptance_criteria: [], constraints: [], dependencies: [], file_scope: [], status: "UNKNOWN", revision: 1 });
  assert.equal(invalid.valid, false);
  assert.match(JSON.stringify(invalid.errors), /unknown critical status/u);
});

test("Outcome Analytics and Adaptive Orchestration expose measured limits", () => {
  const fx = fixture();
  try {
    const analysis = analyzePrompt({ prompt: "Research, implement and verify a TypeScript change.", project: "analytics-project" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "analytics-project" });
    const report = outcomeAnalytics(fx.store, "analytics-project");
    assert.equal(report.status, "MEASURED");
    assert.equal((report.metrics as Record<string, unknown>).provider_tokens, null);
    const recommendation = orchestrationForPlan(fx.store, { plan_id: String(plan.plan_id), project: "analytics-project", available_parallelism: 4 });
    assert.ok(["SEQUENTIAL", "BOUNDED_PARALLEL", "STAGED"].includes(String(recommendation.strategy)));
    assert.equal(typeof recommendation.reproducibility_hash, "string");
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("new component operations are callable through the existing MCP boundary", () => {
  const fx = fixture();
  const context: ToolContext = { db: () => { throw new Error("primary unavailable in fixture"); }, sessionId: null, defaultProject: "mcp-v2", aiPanicStore: fx.store };
  try {
    const protocol = callTool("ai_panic", { operation: "protocol" }, context);
    assert.equal(protocol.isError, undefined);
    const stats = callTool("ai_panic", { operation: "context_stats", project: "mcp-v2" }, context);
    assert.equal(stats.isError, undefined);
    const appended = callTool("ai_panic", { operation: "append_evidence", project: "mcp-v2", revision: 1, event_type: "mcp_probe", category: "OBSERVED", source: "test", result: { ok: true }, dedupe_key: "mcp-probe" }, context);
    assert.equal(appended.isError, undefined);
    const listed = callTool("ai_panic", { operation: "list_evidence", project: "mcp-v2", limit: 5 }, context);
    assert.equal(listed.isError, undefined);
    assert.equal((listed.structuredContent as { results: unknown[] }).results.length, 1);
    const outcome = callTool("ai_panic", { operation: "outcome_stats", project: "mcp-v2" }, context);
    assert.equal(outcome.isError, undefined);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});
