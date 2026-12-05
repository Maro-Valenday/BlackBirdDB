import { GLOBAL_PROJECT, type StoredRecord } from "./records.ts";
import { estimateTokens } from "./tokenizer.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import { redactCredentials } from "./telemetry.ts";
import type { ProvenanceRow } from "./cluster-meta.ts";
import type { PersistedEvidenceFreshness } from "./evidence-freshness-engine.ts";
import type { RetrievalHit } from "./retrieval.ts";

export const MEMORY_COMPRESSION_SCHEMA_VERSION = 1;
export const L1_COMPRESSION_ALGORITHM = "deterministic-l1-v1";

export interface CompactMemoryView {
  view_id: string;
  level: "L1";
  source_record_ids: string[];
  project: string;
  scope: "PROJECT" | "GLOBAL";
  kind: string;
  status: StoredRecord["status"];
  status_note: string;
  source: string | null;
  provenance: ProvenanceRow[];
  evidence_freshness?: EvidenceFreshnessSummary;
  title: string;
  excerpt: string;
  relevance: RetrievalHit["relevance"];
  freshness: RetrievalHit["freshness"];
  evidence: RetrievalHit["evidence"];
  stability: string;
  updated_at: string;
  metadata: {
    schema_version: number;
    source_fingerprint: string;
    algorithm_version: string;
    generated_at: string;
    estimated_input_tokens: number;
    estimated_output_tokens: number;
    validity: "CURRENT_AT_RETRIEVAL";
    method: "deterministic";
    limitations: string[];
  };
}

export interface EvidenceFreshnessSummary {
  state: PersistedEvidenceFreshness["state"];
  reasons: string[];
  source_refs: string[];
  checked_at: string | null;
}

export interface SemanticSummaryNotConfigured {
  status: "NOT_CONFIGURED" | "SCOPE_MISMATCH";
  level: "L2";
  summary: null;
  metadata: {
    schema_version: number;
    source_record_ids: string[];
    project: string | null;
    source_fingerprint: string | null;
    algorithm_version: "semantic-summary-v1";
    generated_at: string;
    estimated_input_tokens: number;
    estimated_output_tokens: 0;
    validity: "NOT_CREATED";
    method: "not_configured";
    limitations: string[];
  };
}

/** Stable content identity shared by automatic context and the Bridge. */
export function memoryContentKey(record: Pick<StoredRecord, "project" | "kind" | "title" | "body">): string {
  return canonicalJson([record.project, record.kind, record.title, record.body]);
}

export function statusNote(status: StoredRecord["status"]): string {
  switch (status) {
    case "PROVEN":
      return "PROVEN in BBDB; query relevance is separate and may still need checking.";
    case "UNPROVEN":
      return "UNPROVEN claim; do not present as established fact.";
    case "BLOCKED":
      return "BLOCKED or unresolved; do not present as a confirmed outcome.";
    case "SUPERSEDED":
      return "SUPERSEDED history; not a current claim.";
  }
}

export function contextRecord(view: CompactMemoryView, conflicting = false): Record<string, unknown> {
  const provenance = view.provenance.length === 0
    ? undefined
    : view.provenance.map(({ source_type, source_ref, verified_at, evidence_strength }) => ({
        type: source_type,
        ref: source_ref,
        verified: verified_at,
        strength: evidence_strength,
      }));
  return {
    id: view.source_record_ids[0],
    kind: view.kind,
    status: view.status,
    scope: view.scope,
    project: view.project,
    ...(view.source === null ? {} : { source: view.source }),
    ...(provenance === undefined ? {} : { provenance }),
    ...(view.evidence_freshness === undefined ? {} : { evidence_freshness: view.evidence_freshness }),
    relevance: view.relevance,
    freshness: view.freshness,
    evidence: view.evidence,
    stability: view.stability,
    ...(conflicting ? { conflicting: true } : {}),
    title: view.title,
    excerpt: view.excerpt,
  };
}

export function compactMemoryHit(
  hit: RetrievalHit,
  record: StoredRecord,
  generatedAt = new Date().toISOString(),
  provenance: readonly ProvenanceRow[] = [],
  evidenceFreshness: readonly PersistedEvidenceFreshness[] = [],
): CompactMemoryView | null {
  if (
    record.id !== hit.id ||
    record.project !== hit.project ||
    record.kind !== hit.kind ||
    record.status !== hit.status ||
    record.updated_at !== hit.updated_at ||
    record.superseded_by !== null ||
    record.status === "SUPERSEDED"
  ) return null;

  const title = redactCredentials(record.title);
  const excerpt = redactCredentials(hit.excerpt);
  const safeProvenance = provenance.map((item) => ({
    ...item,
    source_ref: item.source_ref === null ? null : redactCredentials(item.source_ref),
  }));
  const freshnessRank: Record<PersistedEvidenceFreshness["state"], number> = {
    CURRENT: 0,
    PENDING: 1,
    UNVERIFIABLE: 2,
    MISSING: 3,
    STALE: 4,
    CONFLICTED: 5,
  };
  const evidence_freshness = evidenceFreshness.length === 0
    ? undefined
    : (() => {
        const ordered = [...evidenceFreshness].sort((a, b) => {
          const rank = freshnessRank[a.state] - freshnessRank[b.state];
          if (rank !== 0) return rank;
          return a.sourceRef.localeCompare(b.sourceRef);
        });
        const worst = ordered.reduce((current, item) => freshnessRank[item.state] > freshnessRank[current.state] ? item : current, ordered[0]!);
        return {
          state: worst.state,
          reasons: [...new Set(ordered.map((item) => item.reason))].sort(),
          source_refs: [...new Set(ordered.map((item) => item.sourceRef))].sort(),
          checked_at: ordered.map((item) => item.checkedAt).sort().at(-1) ?? null,
        } satisfies EvidenceFreshnessSummary;
      })();
  const scope = record.project === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT";
  const sourceFingerprint = sha256Hex(canonicalJson({
    id: record.id,
    project: record.project,
    kind: record.kind,
    status: record.status,
    updated_at: record.updated_at,
    content_hash: record.content_hash,
    source: record.source,
    provenance,
    title,
    excerpt,
  }));
  const base = {
    id: record.id,
    level: "L1" as const,
    kind: record.kind,
    status: record.status,
    status_note: statusNote(record.status),
    scope,
    project: record.project,
    source: record.source,
    provenance: safeProvenance,
    ...(evidence_freshness === undefined ? {} : { evidence_freshness }),
    updated_at: record.updated_at,
    relevance: hit.relevance,
    freshness: hit.freshness,
    evidence: hit.evidence,
    stability: hit.stability,
    conflicting: false,
    title,
    excerpt,
  };
  const inputTokens = estimateTokens(`${record.title}\n${record.body}`);
  const outputTokens = estimateTokens(JSON.stringify(base));

  return {
    view_id: `l1_${sha256Hex(`${L1_COMPRESSION_ALGORITHM}:${sourceFingerprint}`).slice(0, 32)}`,
    level: "L1",
    source_record_ids: [record.id],
    project: record.project,
    scope,
    kind: record.kind,
    status: record.status,
    status_note: statusNote(record.status),
    source: record.source,
    provenance: safeProvenance,
    ...(evidence_freshness === undefined ? {} : { evidence_freshness }),
    title,
    excerpt,
    relevance: hit.relevance,
    freshness: hit.freshness,
    evidence: hit.evidence,
    stability: hit.stability,
    updated_at: record.updated_at,
    metadata: {
      schema_version: MEMORY_COMPRESSION_SCHEMA_VERSION,
      source_fingerprint: sourceFingerprint,
      algorithm_version: L1_COMPRESSION_ALGORITHM,
      generated_at: generatedAt,
      estimated_input_tokens: inputTokens,
      estimated_output_tokens: outputTokens,
      validity: "CURRENT_AT_RETRIEVAL",
      method: "deterministic",
      limitations: ["Only a query-focused excerpt is included; the canonical body remains in L0."],
    },
  };
}

export function semanticSummaryNotConfigured(
  views: readonly CompactMemoryView[],
  generatedAt = new Date().toISOString(),
): SemanticSummaryNotConfigured {
  const projects = [...new Set(views.map((view) => view.project))];
  const project = projects.length === 1 ? projects[0]! : null;
  const scopeMismatch = views.length > 0 && projects.length !== 1;
  const sourceRecordIds = [...new Set(views.flatMap((view) => view.source_record_ids))];
  const fingerprints = views.map((view) => view.metadata.source_fingerprint);
  const sourceFingerprint = scopeMismatch || views.length === 0
    ? null
    : sha256Hex(canonicalJson({ project, fingerprints }));

  return {
    status: scopeMismatch ? "SCOPE_MISMATCH" : "NOT_CONFIGURED",
    level: "L2",
    summary: null,
    metadata: {
      schema_version: MEMORY_COMPRESSION_SCHEMA_VERSION,
      source_record_ids: sourceRecordIds,
      project,
      source_fingerprint: sourceFingerprint,
      algorithm_version: "semantic-summary-v1",
      generated_at: generatedAt,
      estimated_input_tokens: views.reduce((sum, view) => sum + view.metadata.estimated_input_tokens, 0),
      estimated_output_tokens: 0,
      validity: "NOT_CREATED",
      method: "not_configured",
      limitations: [
        "No supported summary provider is configured; no summary was generated or cached.",
        "Canonical L0 records and deterministic L1 views remain available.",
      ],
    },
  };
}
