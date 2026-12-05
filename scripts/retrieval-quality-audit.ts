/** Offline retrieval audit. Uses only synthetic reports and throwaway SQLite. */
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeQuery } from "../src/core/normalize.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "../tests/support/migrated-store.ts";

type Json = Record<string, any>;
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_CORPUS = join(ROOT, "benchmarks", "memory-quality", "corpus.json");
const LONG_PREFIX = "This is one controlled TEST_ONLY verification of automatic BBDB Memory Brain injection. Do not call tools, do not request tools, and do not perform any file or shell action. Using only the memory context automatically supplied before the upstream request, answer this question in one or two short sentences: ";
const DIAGNOSTIC_CASES = [
  ["schema", "AUDIT_SCHEMA_V22", "AUDIT_SCHEMA_V22 schema version 22 integrity check result"],
  ["migration", "AUDIT_MIGRATION_V22", "AUDIT_MIGRATION_V22 V22 migration applied production database"],
  ["sqlite", "AUDIT_SQLITE_FK0", "AUDIT_SQLITE_FK0 SQLite foreign key violations zero"],
  ["outbox", "AUDIT_OUTBOX_LEDGER", "AUDIT_OUTBOX_LEDGER outbox delivered ledger acquired"],
  ["provenance", "AUDIT_PROVENANCE_CODEX", "AUDIT_PROVENANCE_CODEX provenance codex response identity"],
  ["acquisition", "AUDIT_ACQUISITION_WORKER", "AUDIT_ACQUISITION_WORKER extraction acquisition worker persisted"],
  ["proxy", "AUDIT_PROXY_ROUTE", "AUDIT_PROXY_ROUTE proxy route responses loopback"],
  ["ranking", "AUDIT_RANKING_V3", "AUDIT_RANKING_V3 Ranking V3 recall precision"],
] as const;

function readJson(path: string): Json { return JSON.parse(readFileSync(path, "utf8")) as Json; }
function mean(values: number[]): number | null { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; }
function args(argv: string[]): Json {
  const out: Json = { outDir: join(ROOT, ".tmp", "retrieval-quality-audit"), corpus: DEFAULT_CORPUS, candidate: null, baseline: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--help") out.help = true;
    else if (arg === "--out-dir" && next) out.outDir = resolve(next), i += 1;
    else if (arg === "--corpus" && next) out.corpus = resolve(next), i += 1;
    else if (arg === "--candidate-report" && next) out.candidate = resolve(next), i += 1;
    else if (arg === "--baseline-report" && next) out.baseline = resolve(next), i += 1;
    else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}
function usage(): void {
  console.log("node scripts/retrieval-quality-audit.ts --candidate-report PATH [--baseline-report PATH] [--corpus PATH] [--out-dir PATH]");
}

function gradedNdcg(grades: number[], expected: number[]): number | null {
  if (!expected.length) return null;
  const dcg = grades.reduce((sum, grade, index) => sum + ((2 ** grade) - 1) / Math.log2(index + 2), 0);
  const ideal = [...expected].sort((a, b) => b - a).reduce((sum, grade, index) => sum + ((2 ** grade) - 1) / Math.log2(index + 2), 0);
  return ideal === 0 ? 0 : dcg / ideal;
}

function metrics(report: Json, corpus: Json): Json {
  const records = new Map<string, Json>((corpus.records as Json[]).map((item) => [String(item.key), item]));
  const scenarioDefinitions = new Map<string, Json>((corpus.scenarios as Json[]).map((item) => [String(item.id), item]));
  const rows = (report.scenarios ?? []) as Json[];
  const applicable = rows.filter((row) => row.expected_empty !== true && (row.expected_keys ?? []).length > 0);
  const recall = (k: number): number | null => mean(applicable.map((row) => {
    const expected = new Set<string>(row.expected_keys ?? []);
    return [...expected].filter((key) => (row.actual_keys ?? []).slice(0, k).includes(key)).length / expected.size;
  }));
  const firstRanks = applicable.map((row) => {
    const expected = new Set<string>(row.expected_keys ?? []);
    const rank = (row.actual_keys ?? []).findIndex((key: string) => expected.has(key));
    return rank < 0 ? 0 : 1 / (rank + 1);
  });
  const graded = applicable.map((row) => {
    const definition = scenarioDefinitions.get(String(row.id));
    const expected = new Map<string, number>((definition?.expected_relevant ?? []).map((entry: Json) => [String(entry.key), Number(entry.grade ?? 1)]));
    const grades = (row.actual_keys ?? []).slice(0, 5).map((key: string) => expected.get(key) ?? 0);
    return gradedNdcg(grades, [...expected.values()]) ?? 0;
  });
  const allHits = rows.flatMap((row) => (row.actual_keys ?? []).map((key: string) => ({ row, record: records.get(key) })));
  const provenHits = allHits.filter(({ record }) => record?.status === "PROVEN" && record?.superseded_by == null);
  const unprovenLeakage = allHits.filter(({ record }) => record?.status === "UNPROVEN").length;
  const supersededLeakage = allHits.filter(({ record }) => record?.status === "SUPERSEDED" || record?.superseded_by != null).length;
  const scopeLeakage = allHits.filter(({ row, record }) => {
    if (!record) return false;
    const definition = scenarioDefinitions.get(String(row.id));
    const scope = definition?.scope;
    const project = definition?.project;
    if (scope === "project") return record.project !== project;
    if (scope === "global") return record.project !== "OpenCode-Global";
    return record.project !== project && record.project !== "OpenCode-Global";
  }).length;
  const duplicateDelivery = rows.filter((row) => {
    const keys = row.actual_keys ?? [];
    const hashes = keys.map((key: string) => records.get(key)?.content_hash ?? key);
    return new Set(hashes).size !== hashes.length;
  }).length;
  const budgeted = report.metrics?.by_strategy?.budgeted;
  const budget = Number(report.run_configuration?.context?.budgeted_token_limit ?? 120);
  return {
    cases: rows.length,
    recall_at_1: recall(1), recall_at_3: recall(3), recall_at_5: recall(5),
    mrr: mean(firstRanks), ndcg_at_5: mean(graded),
    precision_at_5: mean(rows.map((row) => {
      const expected = new Set<string>(row.expected_keys ?? []);
      return (row.actual_keys ?? []).slice(0, 5).filter((key: string) => expected.has(key)).length / 5;
    })),
    empty_result_rate: mean(rows.map((row) => row.actual_empty === true ? 1 : 0)),
    raw_core_eligible_proven_hit_rate: allHits.length ? provenHits.length / allHits.length : null,
    raw_core_unproven_leakage_rate: allHits.length ? unprovenLeakage / allHits.length : 0,
    raw_core_superseded_leakage_rate: allHits.length ? supersededLeakage / allHits.length : 0,
    raw_core_cross_scope_leakage_rate: allHits.length ? scopeLeakage / allHits.length : 0,
    duplicate_delivery_rate: rows.length ? duplicateDelivery / rows.length : 0,
    context_budget_utilization: typeof budgeted?.context_tokens_estimate === "number" ? budgeted.context_tokens_estimate / budget : null,
    latency_ms: report.metrics?.overall?.latency_ms ?? null,
  };
}

function longQueryAblation(): Json {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-retrieval-audit-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  try {
    const saved = DIAGNOSTIC_CASES.map(([key, marker, body]) => ({ key, marker, body, record: saveRecord(store.db, {
      title: marker,
      body,
      kind: "fact", project: "Audit-Project", status: "PROVEN",
      evidence: "disposable fixture", meta: { evidence_kind: "test_run" }, stability: "durable",
    }).record }));
    const cases = saved.map(({ key, marker, body, record }) => {
      const query = `${LONG_PREFIX}${body}? Include marker ${marker}.`;
      const legacyTokens = [...query.matchAll(/[\p{L}\p{N}_]+/gu)].slice(0, 32).map((match) => match[0]);
      const legacyMatch = legacyTokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
      const legacyHits = store.db.prepare("SELECT r.id FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ?").all(legacyMatch) as Array<{ id: string }>;
      const current = retrieve(store.db, { query, project: "Audit-Project", scope: "project", limit: 5, maxChars: 2_000, now: "2026-11-22T00:00:00.000Z" });
      const normalized = normalizeQuery(query);
      return {
        id: key,
        legacy_hits: legacyHits.length,
        legacy_target_hit: legacyHits.some((hit) => hit.id === record.id),
        candidate_top_id: current.hits[0]?.id ?? null,
        expected_top_id: record.id,
        candidate_hit_at_1: current.hits[0]?.id === record.id,
        candidate_recall_at_5: current.hits.some((hit) => hit.id === record.id) ? 1 : 0,
        leakage: current.hits.some((hit) => hit.status !== "PROVEN" || hit.project !== "Audit-Project"),
        prioritized_terms_present: normalizeQuery(body).terms.filter((term) => term.length > 3).every((term) => normalized.searchTerms?.includes(term) === true),
        term_count: normalized.searchTerms?.length ?? 0,
      };
    });
    return {
      fixture: "8 disposable explicit PROVEN technical facts; fixture-grounded labels",
      case_count: cases.length,
      legacy_miss_count: cases.filter((item) => item.legacy_target_hit === false).length,
      candidate_hit_at_1: cases.filter((item) => item.candidate_hit_at_1).length / cases.length,
      candidate_recall_at_5: cases.reduce((sum, item) => sum + item.candidate_recall_at_5, 0) / cases.length,
      leakage_rate: cases.filter((item) => item.leakage).length / cases.length,
      cases,
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function markdown(result: Json): string {
  const lines = ["# Offline Retrieval Quality Audit", "", `- Status: **${result.status}**`, "- Synthetic corpus: `" + result.corpus_id + "` (" + result.synthetic_cases + " scenarios)", "", "## Metrics", "", "| Metric | Baseline | Candidate | Delta |", "| --- | ---: | ---: | ---: |"];
  for (const name of ["recall_at_1", "recall_at_3", "recall_at_5", "mrr", "ndcg_at_5", "precision_at_5", "empty_result_rate", "raw_core_eligible_proven_hit_rate", "raw_core_unproven_leakage_rate", "raw_core_superseded_leakage_rate", "raw_core_cross_scope_leakage_rate", "duplicate_delivery_rate", "context_budget_utilization"]) {
    const b = result.baseline_metrics?.[name] ?? "N/A"; const c = result.candidate_metrics?.[name] ?? "N/A";
    const d = typeof b === "number" && typeof c === "number" ? c - b : "N/A";
    lines.push(`| ${name} | ${b} | ${c} | ${d} |`);
  }
  lines.push("", "## Long-query ablation", "", `- Cases: **${result.long_query_ablation.case_count}**`, `- Legacy first-32 complete misses: **${result.long_query_ablation.legacy_miss_count}/${result.long_query_ablation.case_count}**`, `- Candidate hit@1: **${result.long_query_ablation.candidate_hit_at_1}**`, `- Candidate Recall@5: **${result.long_query_ablation.candidate_recall_at_5}**`, `- Leakage rate: **${result.long_query_ablation.leakage_rate}**`, `- Nodule/production access: **0**`, "", "## Reproduction", "", "```powershell", "node scripts/memory-quality-lab.ts --out-dir .tmp\\retrieval-quality-candidate --ranking v3", "node scripts/retrieval-quality-audit.ts --candidate-report .tmp\\retrieval-quality-candidate\\latest.json", "```", "");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = args(process.argv.slice(2));
  if (options.help) return usage();
  if (!options.candidate) throw new Error("--candidate-report is required");
  const corpus = readJson(options.corpus);
  const candidateReport = readJson(options.candidate);
  const baselineReport = options.baseline ? readJson(options.baseline) : null;
  const candidateMetrics = metrics(candidateReport, corpus);
  const baselineMetrics = baselineReport ? metrics(baselineReport, corpus) : null;
  const ablation = longQueryAblation();
  const status = candidateReport.status === "PASS" && ablation.candidate_hit_at_1 === 1 && ablation.legacy_miss_count === ablation.case_count && ablation.leakage_rate === 0 ? "PASS" : "INCOMPLETE";
  const result = { schema_version: 1, status, corpus_id: corpus.corpus_id, synthetic_cases: corpus.scenarios.length, candidate_metrics: candidateMetrics, baseline_metrics: baselineMetrics, long_query_ablation: ablation, limitations: ["Synthetic labels are fixture-grounded and separate from production memory.", "Token counts are the existing estimateTokens planning heuristic, not provider billing."] };
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(join(options.outDir, "latest.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  writeFileSync(join(options.outDir, "latest.md"), `${markdown(result)}\n`, "utf8");
  console.log(JSON.stringify({ status, reports: [join(options.outDir, "latest.json"), join(options.outDir, "latest.md")], long_query_ablation: ablation, candidate_metrics: candidateMetrics }, null, 2));
}
main().catch((error) => { console.error(error instanceof Error ? error.stack ?? error.message : String(error)); process.exitCode = 2; });
