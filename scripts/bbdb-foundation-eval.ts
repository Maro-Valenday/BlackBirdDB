import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { EVALUATION_SCHEMA_VERSION, evaluateRetrieval, evaluateToolSelection, unifiedEvaluationGate, type RetrievalCase, type ToolSelectionCase, type ToolSelectionDecision } from "../src/core/evaluation.ts";
import { buildContextBridge } from "../src/core/context-bridge.ts";
import { semanticSummaryNotConfigured } from "../src/core/memory-compression.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";
import { estimateTokens } from "../src/core/tokenizer.ts";

const root = resolve(process.cwd());
const outDir = resolve(process.argv.includes("--out-dir") ? process.argv[process.argv.indexOf("--out-dir") + 1]! : join(root, ".tmp", "bbdb-foundation-completion-v1", "evaluation"));
mkdirSync(outDir, { recursive: true });
// Every run gets a fresh fixture. Reusing the previous SQLite file makes the
// second run compare against accumulated records and can trigger duplicate or
// supersede conflicts before evaluation starts.
const dbPath = join(outDir, `retrieval-fixture-${randomUUID()}.sqlite`);
const store = openStore({ path: dbPath, schemaCheck: "skip" });
try {
  migrate(store.db);
  const relevant = saveRecord(store.db, { title: "SQLite busy retry", body: "Bounded transaction retry handles SQLITE_BUSY without changing project scope.", kind: "fact", project: "eval-project" }).record;
  saveRecord(store.db, { title: "SQLite retry example", body: "A separate example mentions SQLITE_BUSY retry but is not the procedure.", kind: "fact", project: "eval-project" });
  const distractor = saveRecord(store.db, { title: "SQLite deployment note", body: "Deployment notes are not a lock retry procedure.", kind: "fact", project: "other-project" }).record;
  const stale = saveRecord(store.db, { title: "SQLite busy retry old guidance", body: "Old SQLite busy retry configuration before the replacement.", kind: "fact", project: "eval-project" }).record;
  saveRecord(store.db, { title: "SQLite retry migration note", body: "The active SQLite retry guidance replaces the old busy retry configuration.", kind: "fact", project: "eval-project", supersedes: stale.id });
  const search = retrieve(store.db, { query: "SQLITE_BUSY retry", project: "eval-project", scope: "project", limit: 5, maxChars: 4000 });
  const baselineRanked = search.hits.map((hit) => hit.id);
  const candidateRanked = baselineRanked.slice(0, 1);
  const retrievalCases: RetrievalCase[] = [{ id: "retrieval-001", query: "SQLITE_BUSY retry", relevant: [relevant.id], ranked: baselineRanked, wrongScope: [distractor.id] }];
  const candidateRetrievalCases: RetrievalCase[] = [{ ...retrievalCases[0]!, ranked: candidateRanked }];
  const baselineRetrieval = evaluateRetrieval(retrievalCases, { corpusId: "bbdb-foundation-retrieval-v1", corpusKind: "synthetic" });
  const candidateRetrieval = evaluateRetrieval(candidateRetrievalCases, { corpusId: "bbdb-foundation-retrieval-v1", corpusKind: "synthetic" });
  const selectionCases: ToolSelectionCase[] = [{ id: "selection-001", allowedTools: ["memory_search", "memory_get"], minimumCalls: 1, maximumCalls: 2, expectedOrder: ["memory_search"], constraintsSatisfied: true, outcomeQuality: 1, groundTruth: { source: "fixture", reference: "foundation-selection-fixture-v1" } }];
  const baselineDecisions: ToolSelectionDecision[] = [{ caseId: "selection-001", calls: ["memory_search", "memory_get"], constraintsSatisfied: true, outcomeQuality: 1 }];
  const candidateDecisions: ToolSelectionDecision[] = [{ caseId: "selection-001", calls: ["memory_search"], constraintsSatisfied: true, outcomeQuality: 1 }];
  const baselineSelection = evaluateToolSelection(selectionCases, baselineDecisions);
  const candidateSelection = evaluateToolSelection(selectionCases, candidateDecisions);
  const gate = unifiedEvaluationGate({ baselineRetrieval, candidateRetrieval, baselineSelection, candidateSelection, heldOutMatch: true });
  const bridgeQuery = "SQLITE_BUSY retry";
  const bridgeBaselineSearch = retrieve(store.db, {
    query: bridgeQuery,
    project: "eval-project",
    scope: "both",
    limit: 6,
    maxChars: 4800,
    maxTokens: 1200,
  });
  const bridgeStarted = performance.now();
  const bridgeCandidate = buildContextBridge(store.db, {
    query: bridgeQuery,
    project: "eval-project",
    maxRecords: 6,
    maxTokens: 800,
    timeoutMs: 1000,
  });
  const bridgeLatencyMs = Math.max(0, performance.now() - bridgeStarted);
  const bridgeCases: RetrievalCase[] = [{
    id: "context-bridge-001",
    query: bridgeQuery,
    relevant: [relevant.id],
    wrongScope: [distractor.id],
    stale: [stale.id],
    ranked: bridgeBaselineSearch.hits.map((hit) => hit.id),
  }];
  const bridgeCandidateCases: RetrievalCase[] = [{
    ...bridgeCases[0]!,
    ranked: bridgeCandidate.source_record_ids,
  }];
  const bridgeBaselineEvaluation = evaluateRetrieval(bridgeCases, { corpusId: "bbdb-context-bridge-fixture-v1", corpusKind: "synthetic" });
  const bridgeCandidateEvaluation = evaluateRetrieval(bridgeCandidateCases, { corpusId: "bbdb-context-bridge-fixture-v1", corpusKind: "synthetic" });
  const baselinePayloadTokens = estimateTokens(JSON.stringify(bridgeBaselineSearch.hits));
  const bridgeL2 = semanticSummaryNotConfigured(bridgeCandidate.entries);
  const bridgeMetrics = {
    fixture: "same isolated SQLite database; existing retrieve() ranked the baseline and supplied Bridge candidates",
    baseline: bridgeBaselineEvaluation,
    candidate: bridgeCandidateEvaluation,
    context: {
      status: bridgeCandidate.status,
      reason: bridgeCandidate.reason,
      records: bridgeCandidate.entries.length,
      baseline_retrieval_payload_estimated_tokens: baselinePayloadTokens,
      injected_block_estimated_tokens: bridgeCandidate.estimated_tokens,
      canonical_source_estimated_tokens: bridgeCandidate.input_estimated_tokens,
      estimated_token_delta_vs_retrieval_payload: bridgeCandidate.estimated_tokens - baselinePayloadTokens,
      truncated: bridgeCandidate.truncated,
      latency_ms: bridgeLatencyMs,
      latency_limit_ms: 1000,
      cache: "NOT_IMPLEMENTED; cache hit and miss rates are N/A",
      l2_summary_status: bridgeL2.status,
      provenance_complete: bridgeCandidate.entries.every((entry) => entry.source_record_ids.length === 1 && entry.metadata.source_fingerprint.length === 64),
      stale_record_absent: !bridgeCandidate.source_record_ids.includes(stale.id),
      wrong_scope_record_absent: !bridgeCandidate.source_record_ids.includes(distractor.id),
      limitations: [
        "Token values use BBDB estimateTokens and are planning estimates, not provider token counts.",
        "One synthetic query does not establish semantic quality on real agent workloads.",
        "No real provider, session, cache, or external model was used.",
      ],
    },
  };
  const report = {
    schema_version: EVALUATION_SCHEMA_VERSION,
    status: gate.status,
    generated_at: new Date().toISOString(),
    storage: { path: dbPath, primary_db_used: false },
    baseline: { retrieval: baselineRetrieval, selection: baselineSelection },
    candidate: { retrieval: candidateRetrieval, selection: candidateSelection },
    context_bridge: bridgeMetrics,
    strategies: {
      retrieval: { baseline: "production-retrieve", candidate: "candidate-top1-truncation-v1" },
      selection: { baseline: "fixture-two-call", candidate: "candidate-minimal-call-v1" },
    },
    gate,
    real_provider_e2e: "BLOCKED",
    production_action: gate.production_action,
  };
  writeFileSync(join(outDir, "latest.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(report, null, 2));
} finally {
  store.close();
}
