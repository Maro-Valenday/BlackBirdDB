/**
 * Controlled Memory Maintenance V1.
 *
 * This module is intentionally read-only. It opens an explicitly supplied
 * SQLite file with DatabaseSync({ readOnly: true }), verifies the current
 * schema using SELECT-only checks, and returns findings. It does not import
 * saveRecord, updateRecord, lifecycle writers, migrate(), or observability.
 * Recommendations are data in the report; they are never applied here.
 */

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

import { ALLOWED_EVIDENCE_KINDS, isEvidenceKind, RECORD_STATUSES, isRecordStatus } from "./evidence.ts";
import {
  LINK_RELATIONS,
  LIFECYCLE_STATUSES,
  SOURCE_TYPES,
  isEvidenceStrength,
  isLinkRelation,
  isLifecycleStatus,
  isSourceType,
} from "./cluster-meta.ts";
import { DEDUP_THRESHOLDS } from "./dedup.ts";
import {
  claimTerms,
  findConflicts,
  foldForEquality,
  lexicalOverlap,
  opposingAxis,
  titlesRelated,
  tokenJaccard,
} from "./conflict.ts";
import { lifecycleFromDates } from "./freshness.ts";
import { foldText, normalizeQuery } from "./normalize.ts";
import { RECORD_KINDS, RECORD_SOURCES } from "./records.ts";
import { retrieve } from "./retrieval.ts";
import { prepareReadOnlySnapshotInput, readonlySqliteUrl, type ReadOnlySnapshotInput } from "./read-only-snapshot.ts";
import { assertSchemaReady, BlackBirdError, SCHEMA_VERSION } from "./store.ts";
import { collapseWhitespace, contentHash } from "./text.ts";

export const MAINTENANCE_ANALYZER_VERSION = "maintenance-v1";
export const LARGE_BODY_CHARS = 4_000;
export const TEMPORARY_MARKER_PATTERN = /\b(?:todo|temporary|for\s+now|follow[- ]?up|пока|временно)\b/iu;

export const MAINTENANCE_CATEGORIES = Object.freeze([
  "exact_duplicate",
  "possible_duplicate",
  "conflict",
  "stale",
  "provenance",
  "integrity",
  "inefficient",
  "search_consistency",
] as const);
export type MaintenanceCategory = (typeof MAINTENANCE_CATEGORIES)[number];

export const MAINTENANCE_SEVERITIES = Object.freeze(["critical", "high", "medium", "low"] as const);
export type MaintenanceSeverity = (typeof MAINTENANCE_SEVERITIES)[number];

export const MAINTENANCE_CONFIDENCE = Object.freeze(["High", "Medium", "Low"] as const);
export type MaintenanceConfidence = (typeof MAINTENANCE_CONFIDENCE)[number];

export const MAINTENANCE_ACTIONS = Object.freeze([
  "merge",
  "supersede",
  "retract",
  "archive",
  "reinforce",
  "inspect",
  "none",
] as const);
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];

export interface MaintenanceRecommendation {
  action: MaintenanceAction;
  record_ids: string[];
  rationale: string;
  preconditions: string[];
  risks: string[];
  expected_result: string;
}

export interface MaintenanceFinding {
  finding_id: string;
  category: MaintenanceCategory;
  severity: MaintenanceSeverity;
  confidence: MaintenanceConfidence;
  record_ids: string[];
  evidence: string[];
  detected_by: string;
  recommended_action: MaintenanceRecommendation;
  limitations: string[];
  requires_human_review: true;
  excerpts?: Record<string, string>;
}

export interface MaintenanceRetrievalCheck {
  status: "PASS" | "FAIL" | "INCONCLUSIVE" | "N/A";
  checked: number;
  failures: number;
  detail: string;
}

export interface MaintenanceReport {
  analyzer_version: string;
  schema_version: number;
  status: "PASS" | "INCONCLUSIVE";
  read_only: true;
  writes_performed: false;
  observability: "not_enabled";
  started_at: string;
  completed_at: string;
  duration_ms: number;
  scanned_records: number;
  scanned_meta: number;
  scanned_provenance: number;
  scanned_links: number;
  findings: MaintenanceFinding[];
  summary: {
    by_category: Record<string, number>;
    by_confidence: Record<string, number>;
    by_severity: Record<string, number>;
    records_with_findings: number;
  };
  retrieval_consistency: MaintenanceRetrievalCheck;
  warnings: string[];
}

export interface MaintenanceOptions {
  /** Injected for deterministic expiry checks and lab fixtures. */
  now?: string | Date | undefined;
  /** Include bounded local excerpts in findings. Off by default. */
  includeExcerpts?: boolean | undefined;
}

interface AuditRecord {
  rowid: number;
  id: string;
  kind: string;
  project: string;
  session_id: string | null;
  title: string;
  body: string;
  meta: Record<string, unknown>;
  metaValid: boolean;
  status: string;
  supersedes: string | null;
  superseded_by: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
  stability: string;
  source: string | null;
}

interface RawRecord extends Record<string, unknown> {
  __rowid?: unknown;
}

interface MetaRow extends Record<string, unknown> {
  __rowid?: unknown;
  record_id?: unknown;
  lifecycle_status?: unknown;
}

interface ProvenanceRow extends Record<string, unknown> {
  __rowid?: unknown;
  record_id?: unknown;
  source_type?: unknown;
  source_ref?: unknown;
  verified_at?: unknown;
  evidence_strength?: unknown;
}

interface LinkRow extends Record<string, unknown> {
  __rowid?: unknown;
  from_id?: unknown;
  to_id?: unknown;
  relation?: unknown;
  reason?: unknown;
  created_at?: unknown;
}

interface ScanState {
  records: AuditRecord[];
  recordById: Map<string, AuditRecord>;
  metaRows: MetaRow[];
  metaById: Map<string, MetaRow>;
  provenanceById: Map<string, ProvenanceRow[]>;
  links: LinkRow[];
  findings: MaintenanceFinding[];
  findingKeys: Set<string>;
  includeExcerpts: boolean;
  now: string | Date;
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : typeof value === "string" ? value : null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function idFor(value: unknown, rowid: unknown): string {
  if (nonEmpty(value)) return value;
  return `rowid:${typeof rowid === "number" || typeof rowid === "bigint" ? String(rowid) : "unknown"}`;
}

function boolString(value: boolean): string {
  return value ? "true" : "false";
}

function safeDate(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeExcerpt(record: AuditRecord): string {
  return collapseWhitespace(`${record.title}: ${record.body}`).slice(0, 160);
}

function digest(rule: string, recordIds: readonly string[]): string {
  return createHash("sha256").update(`${rule}|${[...recordIds].sort().join("|")}`, "utf8").digest("hex").slice(0, 16);
}

function scopeCategory(project: string): "GLOBAL" | "PROJECT" {
  return project === "OpenCode-Global" ? "GLOBAL" : "PROJECT";
}

function currentClaim(record: AuditRecord, meta: MetaRow | undefined): boolean {
  const lifecycle = text(meta?.lifecycle_status);
  return record.status !== "SUPERSEDED" && lifecycle !== "ARCHIVED" && lifecycle !== "CONTESTED" && lifecycle !== "EXPIRED";
}

function metaValue(meta: MetaRow | undefined, field: string): unknown {
  return meta === undefined ? undefined : meta[field];
}

function provenanceSignature(rows: ProvenanceRow[] | undefined): string {
  return (rows ?? [])
    .map((row) => [
      typeof row.source_type === "string" ? row.source_type : "?",
      // The raw reference is compared only in this short-lived process state;
      // it is never copied into evidence, recommendations, or report output.
      row.source_ref === null || row.source_ref === undefined ? "NULL" : typeof row.source_ref === "string" ? row.source_ref : `TYPE:${typeof row.source_ref}`,
      typeof row.verified_at === "string" ? row.verified_at : "?",
      typeof row.evidence_strength === "number" ? String(row.evidence_strength) : "?",
    ].join(":"))
    .sort()
    .join("|");
}

function dateWindow(meta: MetaRow | undefined): string {
  return `${String(metaValue(meta, "valid_from") ?? "NULL")}|${String(metaValue(meta, "valid_until") ?? "NULL")}`;
}

function hasLink(state: ScanState, a: string, b: string, relation?: string): boolean {
  return state.links.some((link) => {
    const from = text(link.from_id);
    const to = text(link.to_id);
    return ((from === a && to === b) || (from === b && to === a)) &&
      (relation === undefined || link.relation === relation);
  });
}

function hasLifecycleLink(state: ScanState, a: string, b: string): boolean {
  const relations = new Set(["SUPERSEDES", "CONTRADICTS", "SUPPORTS", "DERIVED_FROM", "REFINES"]);
  return state.links.some((link) => {
    const from = text(link.from_id);
    const to = text(link.to_id);
    return ((from === a && to === b) || (from === b && to === a)) && relations.has(String(link.relation));
  });
}

function addFinding(
  state: ScanState,
  input: Omit<MaintenanceFinding, "finding_id" | "requires_human_review" | "excerpts"> & { rule: string; records?: AuditRecord[] },
): void {
  const recordIds = [...new Set(input.record_ids)].sort();
  const key = `${input.category}|${input.rule}|${recordIds.join("|")}`;
  if (state.findingKeys.has(key)) return;
  state.findingKeys.add(key);
  const finding: MaintenanceFinding = {
    finding_id: `mm1_${digest(input.rule, recordIds)}`,
    category: input.category,
    severity: input.severity,
    confidence: input.confidence,
    record_ids: recordIds,
    evidence: input.evidence,
    detected_by: input.detected_by,
    recommended_action: input.recommended_action,
    limitations: input.limitations,
    requires_human_review: true,
  };
  if (state.includeExcerpts && input.records !== undefined) {
    const excerpts: Record<string, string> = {};
    for (const record of input.records) excerpts[record.id] = safeExcerpt(record);
    finding.excerpts = excerpts;
  }
  state.findings.push(finding);
}

function recommendation(
  action: MaintenanceAction,
  recordIds: string[],
  rationale: string,
  preconditions: string[],
  risks: string[],
  expectedResult: string,
): MaintenanceRecommendation {
  return { action, record_ids: [...new Set(recordIds)].sort(), rationale, preconditions, risks, expected_result: expectedResult };
}

function parseRecord(raw: RawRecord): AuditRecord {
  let meta: Record<string, unknown> = {};
  let metaValid = true;
  if (typeof raw.meta === "string" && raw.meta.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw.meta);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) metaValid = false;
      else meta = parsed as Record<string, unknown>;
    } catch {
      metaValid = false;
    }
  } else if (raw.meta !== null && raw.meta !== undefined) {
    metaValid = false;
  }
  return {
    rowid: Number(raw.__rowid ?? 0),
    id: idFor(raw.id, raw.__rowid),
    kind: text(raw.kind) ?? "",
    project: text(raw.project) ?? "",
    session_id: text(raw.session_id),
    title: text(raw.title) ?? "",
    body: text(raw.body) ?? "",
    meta,
    metaValid,
    status: text(raw.status) ?? "",
    supersedes: text(raw.supersedes),
    superseded_by: text(raw.superseded_by),
    content_hash: text(raw.content_hash) ?? "",
    created_at: text(raw.created_at) ?? "",
    updated_at: text(raw.updated_at) ?? "",
    stability: text(raw.stability) ?? "",
    source: text(raw.source),
  };
}

function validateRecord(state: ScanState, record: AuditRecord): void {
  const ids = [record.id];
  const shapeLimitations = ["the row is identified by its stored id; no repair was attempted"];
  if (!/^rec_[0-9a-f]{16}$/.test(record.id)) {
    addFinding(state, {
      rule: "record_id_format",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["record_id_format=invalid", "expected=rec_16_lower_hex"],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "The identifier does not satisfy the public record id contract.", ["identify whether the row is legacy or hand-edited"], ["changing an id can break links and provenance"], "The identifier is either confirmed legacy or corrected through a reviewed migration."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (!RECORD_KINDS.includes(record.kind as never)) {
    addFinding(state, {
      rule: "record_kind_enum",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["kind=unknown", `allowed_kind_count=${RECORD_KINDS.length}`],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "The stored kind is outside the closed record vocabulary.", ["confirm the intended kind from the original write"], ["reclassifying can alter retrieval and lifecycle semantics"], "A reviewed migration or explicit history decision is made."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (!nonEmpty(record.project) || !nonEmpty(record.title) || !nonEmpty(record.body)) {
    addFinding(state, {
      rule: "required_text",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: [`project_present=${boolString(nonEmpty(record.project))}`, `title_present=${boolString(nonEmpty(record.title))}`, `body_present=${boolString(nonEmpty(record.body))}`],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "A required record field is empty or not readable as text.", ["recover the original value from an authoritative source"], ["inventing missing text would create false memory"], "The row is reviewed without silently filling a value."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (!isRecordStatus(record.status)) {
    addFinding(state, {
      rule: "record_status_enum",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: ["records.status=unknown", `allowed_statuses=${RECORD_STATUSES.join("|")}`],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "The evidence status is outside the closed status vocabulary.", ["inspect the write history before any lifecycle action"], ["coercing status can expose or hide memory in retrieval"], "The invalid status is handled by a reviewed data repair."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (!isRecordStatus(record.status)) return;
  if (!["durable", "normal", "volatile"].includes(record.stability)) {
    addFinding(state, {
      rule: "record_stability_enum",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["stability=unknown", "allowed_stability=durable|normal|volatile"],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "The stored stability value cannot be interpreted by freshness and ranking.", ["confirm the intended stability from the record context"], ["a guessed value changes retrieval ranking"], "A reviewed stability value is assigned or the row remains quarantined."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (record.source !== null && !RECORD_SOURCES.includes(record.source as never)) {
    addFinding(state, {
      rule: "record_source_enum",
      category: "provenance",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["records.source=unknown", `allowed_sources=${RECORD_SOURCES.join("|")}`],
      detected_by: "record_provenance_v1",
      recommended_action: recommendation("inspect", ids, "The writer-source marker is outside its closed vocabulary.", ["identify the writer or legacy format"], ["rewriting source can misrepresent provenance"], "The source is either documented as legacy or repaired through review."),
      limitations: shapeLimitations,
      records: [record],
    });
  }
  if (!record.metaValid) {
    addFinding(state, {
      rule: "meta_json",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: ["records.meta=invalid_json_object"],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "The record metadata cannot be parsed as the object used by the evidence contract.", ["recover metadata from an authoritative source"], ["rewriting metadata may lose proof fields"], "The metadata is reviewed before any status decision."),
      limitations: shapeLimitations,
      records: [record],
    });
  } else {
    const expectedHash = contentHash({
      kind: record.kind,
      project: record.project,
      session_id: record.session_id,
      title: record.title,
      body: record.body,
      meta: record.meta,
      status: record.status,
      stability: record.stability,
    });
    if (record.content_hash !== expectedHash) {
      addFinding(state, {
        rule: "content_hash_mismatch",
        category: "integrity",
        severity: "critical",
        confidence: "High",
        record_ids: ids,
        evidence: ["content_hash_matches_stored_fields=false"],
        detected_by: "record_hash_v1",
        recommended_action: recommendation("inspect", ids, "Stored content does not match the content hash produced by the current contract.", ["compare the row with its write provenance"], ["re-hashing without understanding the change can conceal tampering"], "The discrepancy is explained or repaired through a reviewed migration."),
        limitations: ["the report does not expose either hash value"],
        records: [record],
      });
    }
    if (record.status === "PROVEN") {
      const evidence = record.meta.evidence;
      const evidenceKind = record.meta.evidence_kind;
      if (typeof evidence !== "string" || evidence.trim() === "" || !isEvidenceKind(evidenceKind)) {
        addFinding(state, {
          rule: "proven_without_contract_evidence",
          category: "provenance",
          severity: "critical",
          confidence: "High",
          record_ids: ids,
          evidence: [
            `evidence_present=${boolString(typeof evidence === "string" && evidence.trim() !== "")}`,
            `evidence_kind_valid=${boolString(isEvidenceKind(evidenceKind))}`,
            `allowed_evidence_kinds=${ALLOWED_EVIDENCE_KINDS.join("|")}`,
          ],
          detected_by: "evidence_contract_v1",
          recommended_action: recommendation("inspect", ids, "PROVEN requires non-empty evidence and an allowed meta.evidence_kind.", ["locate the original evidence before changing status"], ["promoting or demoting status without proof changes retrieval trust"], "The record is reviewed and its evidence contract is restored or its status is reconsidered."),
          limitations: ["the evidence text itself is never copied into the report"],
          records: [record],
        });
      }
    }
  }
  const created = safeDate(record.created_at);
  const updated = safeDate(record.updated_at);
  if (created === null || updated === null || updated < created) {
    addFinding(state, {
      rule: "record_timestamps",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: [`created_at_parseable=${boolString(created !== null)}`, `updated_at_parseable=${boolString(updated !== null)}`, `updated_at_after_created_at=${boolString(created !== null && updated !== null && updated >= created)}`],
      detected_by: "record_schema_v1",
      recommended_action: recommendation("inspect", ids, "Record timestamps are missing, invalid, or out of order.", ["check the writer clock and original event"], ["using a guessed timestamp alters freshness"], "The timestamp defect is documented or corrected through review."),
      limitations: ["timestamps are checked for parseability and order only"],
      records: [record],
    });
  }
}

function validateMeta(state: ScanState, meta: MetaRow): void {
  const id = idFor(meta.record_id, meta.__rowid);
  const record = state.recordById.get(id);
  const ids = record === undefined ? [id] : [record.id];
  if (record === undefined) {
    addFinding(state, {
      rule: "meta_parent_missing",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["record_meta.record_id_has_no_records_parent=true"],
      detected_by: "foreign_key_v1",
      recommended_action: recommendation("inspect", ids, "Metadata points to a record that is absent.", ["identify whether the metadata is an orphan from a partial write"], ["deleting an orphan would destroy evidence without understanding its origin"], "The orphan is preserved until its origin is understood."),
      limitations: ["the metadata row may be legacy data from an older schema"],
    });
    return;
  }
  const lifecycle = meta.lifecycle_status;
  if (!isLifecycleStatus(lifecycle)) {
    addFinding(state, {
      rule: "lifecycle_status_enum",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: ["record_meta.lifecycle_status=unknown", `allowed_lifecycle_statuses=${LIFECYCLE_STATUSES.join("|")}`],
      detected_by: "lifecycle_contract_v1",
      recommended_action: recommendation("inspect", ids, "The lifecycle status is outside the supported state machine.", ["inspect lifecycle history before any transition"], ["coercion can reintroduce a retired record into retrieval"], "The state is confirmed or repaired using a reviewed lifecycle operation."),
      limitations: ["the audit cannot infer the intended state from age alone"],
      records: [record],
    });
  }
  for (const field of ["importance", "declared_confidence"] as const) {
    const value = meta[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      addFinding(state, {
        rule: `meta_${field}`,
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: ids,
        evidence: [`${field}_is_unit_interval=false`],
        detected_by: "record_meta_contract_v1",
        recommended_action: recommendation("inspect", ids, `record_meta.${field} is outside the documented unit interval.`, ["confirm the original metadata"], ["clamping changes a stored claim about importance or confidence"], "The value is reviewed before any update."),
        limitations: ["the raw numeric value is omitted from the report"],
        records: [record],
      });
    }
  }
  for (const field of ["canonical_id", "cluster_id", "tier"] as const) {
    if (!nonEmpty(meta[field])) {
      addFinding(state, {
        rule: `meta_${field}_required`,
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: ids,
        evidence: [`record_meta.${field}_present=false`],
        detected_by: "record_meta_contract_v1",
        recommended_action: recommendation("inspect", ids, `record_meta.${field} is required for the current schema.`, ["inspect cluster/lifecycle history"], ["inventing a canonical or cluster id can merge unrelated knowledge"], "The metadata is reviewed without automatic replacement."),
        limitations: ["no value is copied into the report"],
        records: [record],
      });
    }
  }
  const canonical = text(meta.canonical_id);
  if (canonical !== null) {
    const target = state.recordById.get(canonical);
    if (target === undefined) {
      addFinding(state, {
        rule: "canonical_parent_missing",
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: [...ids, canonical],
        evidence: ["record_meta.canonical_id_has_no_records_parent=true"],
        detected_by: "cluster_integrity_v1",
        recommended_action: recommendation("inspect", [...ids, canonical], "The canonical id points to a missing record.", ["check whether the cluster was partially written"], ["choosing a new canonical record changes retrieval context"], "The cluster is reviewed before any metadata update."),
        limitations: ["cluster_id is content-derived and is not treated as a record id"],
        records: [record],
      });
    } else if (target.project !== record.project || target.kind !== record.kind) {
      addFinding(state, {
        rule: "canonical_scope_mismatch",
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: [...ids, target.id],
        evidence: ["canonical_id_same_project=false", "canonical_id_same_kind=false"],
        detected_by: "cluster_integrity_v1",
        recommended_action: recommendation("inspect", [...ids, target.id], "A canonical representative crosses the project or kind boundary.", ["verify the intended cluster scope"], ["changing canonical metadata can leak or merge unrelated knowledge"], "The scope is confirmed before any cluster repair."),
        limitations: ["the report intentionally omits project names"],
        records: [record, target],
      });
    }
  }
}

function validateProvenance(state: ScanState, row: ProvenanceRow): void {
  const id = idFor(row.record_id, row.__rowid);
  const record = state.recordById.get(id);
  const ids = record === undefined ? [id] : [record.id];
  if (record === undefined) {
    addFinding(state, {
      rule: "provenance_parent_missing",
      category: "provenance",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["record_provenance.record_id_has_no_records_parent=true"],
      detected_by: "foreign_key_v1",
      recommended_action: recommendation("inspect", ids, "Provenance points to a missing record.", ["check whether the row came from a partial lifecycle write"], ["removing orphan provenance would lose evidence"], "The provenance row is reviewed and preserved until explained."),
      limitations: ["the source reference is not copied into the report"],
    });
    return;
  }
  if (!isSourceType(row.source_type)) {
    addFinding(state, {
      rule: "provenance_source_type",
      category: "provenance",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["source_type=unknown", `allowed_source_types=${SOURCE_TYPES.join("|")}`],
      detected_by: "provenance_contract_v1",
      recommended_action: recommendation("inspect", ids, "The provenance source type is outside the closed vocabulary.", ["identify the actual source"], ["relabeling provenance without evidence changes trust ranking"], "The source type is confirmed or repaired through review."),
      limitations: ["source_ref and evidence text are never exposed"],
      records: [record],
    });
  }
  if (!isEvidenceStrength(row.evidence_strength)) {
    addFinding(state, {
      rule: "provenance_strength",
      category: "provenance",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["evidence_strength_in_[0,1]=false"],
      detected_by: "provenance_contract_v1",
      recommended_action: recommendation("inspect", ids, "The provenance evidence strength is outside the readable [0,1] range.", ["verify the original measurement or source"], ["clamping strength fabricates confidence"], "The strength is reviewed before any change."),
      limitations: ["the numeric value is omitted from the report"],
      records: [record],
    });
  } else if (row.evidence_strength === 1) {
    addFinding(state, {
      rule: "provenance_strength_maximal",
      category: "provenance",
      severity: "medium",
      confidence: "High",
      record_ids: ids,
      evidence: ["evidence_strength=1", "write_contract_maximum_is_exclusive=true"],
      detected_by: "provenance_contract_v1",
      recommended_action: recommendation("inspect", ids, "The row uses the maximal strength that current write APIs refuse.", ["confirm whether this is legacy data or an out-of-band write"], ["silently lowering strength would rewrite evidence"], "The legacy value is documented or corrected with explicit evidence."),
      limitations: ["read-side compatibility accepts 1.0 so the audit reports rather than rejects the row"],
      records: [record],
    });
  }
}

function validateLink(state: ScanState, link: LinkRow): void {
  const from = text(link.from_id);
  const to = text(link.to_id);
  const ids = [from ?? idFor(null, link.__rowid), to ?? idFor(null, link.__rowid)];
  const fromRecord = from === null ? undefined : state.recordById.get(from);
  const toRecord = to === null ? undefined : state.recordById.get(to);
  if (from === null || to === null || from === to) {
    addFinding(state, {
      rule: "link_endpoint",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: [`from_id_present=${boolString(from !== null)}`, `to_id_present=${boolString(to !== null)}`, `self_reference=${boolString(from !== null && from === to)}`],
      detected_by: "record_links_contract_v1",
      recommended_action: recommendation("inspect", ids, "The link has a missing endpoint or points to itself.", ["identify the intended relation"], ["repairing a graph edge can change lifecycle semantics"], "The edge is reviewed before any change."),
      limitations: ["link reason is not copied into the report"],
    });
  }
  if (fromRecord === undefined || toRecord === undefined) {
    addFinding(state, {
      rule: "link_parent_missing",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: ["link_endpoints_exist=false"],
      detected_by: "foreign_key_v1",
      recommended_action: recommendation("inspect", ids, "A record link points to an absent record.", ["check the foreign key state and partial-write history"], ["deleting the edge may destroy the only trace of a failed transition"], "The dangling edge is reviewed without automatic repair."),
      limitations: ["the report does not include the link reason"],
    });
  }
  if (!isLinkRelation(link.relation)) {
    addFinding(state, {
      rule: "link_relation_enum",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["relation=unknown", `allowed_relations=${LINK_RELATIONS.join("|")}`],
      detected_by: "record_links_contract_v1",
      recommended_action: recommendation("inspect", ids, "The link relation is outside the supported lifecycle vocabulary.", ["identify the intended relationship"], ["coercion can change contradiction or supersede behavior"], "The edge is preserved until its relation is established."),
      limitations: ["link reason is not copied into the report"],
    });
  }
  if (!nonEmpty(link.created_at) || safeDate(link.created_at) === null) {
    addFinding(state, {
      rule: "link_created_at",
      category: "integrity",
      severity: "medium",
      confidence: "High",
      record_ids: ids,
      evidence: ["created_at_parseable=false"],
      detected_by: "record_links_contract_v1",
      recommended_action: recommendation("inspect", ids, "The link timestamp is missing or unreadable.", ["inspect the transition source"], ["inventing a timestamp changes lifecycle chronology"], "The timestamp is explained or repaired explicitly."),
      limitations: ["the stored timestamp is not copied into the report"],
    });
  }
  if (link.relation === "SUPERSEDES" && fromRecord !== undefined && toRecord !== undefined) {
    if (fromRecord.supersedes !== toRecord.id || toRecord.superseded_by !== fromRecord.id) {
      addFinding(state, {
        rule: "supersede_link_alignment",
        category: "integrity",
        severity: "critical",
        confidence: "High",
        record_ids: [fromRecord.id, toRecord.id],
        evidence: ["SUPERSEDES_link_matches_record_pointers=false"],
        detected_by: "lifecycle_integrity_v1",
        recommended_action: recommendation("inspect", [fromRecord.id, toRecord.id], "The explicit SUPERSEDES edge disagrees with the records supersede pointers.", ["inspect the complete lineage"], ["rewriting one side can create a false current record"], "The lineage is reviewed before any lifecycle operation."),
        limitations: ["the edge reason is intentionally omitted"],
        records: [fromRecord, toRecord],
      });
    }
  }
  if (link.relation === "CONTRADICTS" && fromRecord !== undefined && toRecord !== undefined) {
    const fromMeta = state.metaById.get(fromRecord.id);
    const toMeta = state.metaById.get(toRecord.id);
    if (currentClaim(fromRecord, fromMeta) && currentClaim(toRecord, toMeta)) {
      addFinding(state, {
        rule: "explicit_active_contradiction",
        category: "conflict",
        severity: "high",
        confidence: "High",
        record_ids: [fromRecord.id, toRecord.id],
        evidence: ["record_links.relation=CONTRADICTS", "both_records_are_current_claims=true"],
        detected_by: "lifecycle_links_v1",
        recommended_action: recommendation("inspect", [fromRecord.id, toRecord.id], "An explicit contradiction remains between two current claims.", ["compare provenance and current conditions"], ["choosing a winner without evidence can discard a valid context-specific claim"], "A human decides whether to supersede, retract, or preserve both claims."),
        limitations: ["an explicit edge proves a declared relationship, not which claim is correct"],
        records: [fromRecord, toRecord],
      });
    }
  }
}

function validatePointers(state: ScanState, record: AuditRecord): void {
  const ids = [record.id];
  if (record.supersedes !== null) {
    const target = state.recordById.get(record.supersedes);
    if (target === undefined) {
      addFinding(state, {
        rule: "supersedes_target_missing",
        category: "integrity",
        severity: "critical",
        confidence: "High",
        record_ids: [...ids, record.supersedes],
        evidence: ["records.supersedes_target_exists=false"],
        detected_by: "lifecycle_integrity_v1",
        recommended_action: recommendation("inspect", [...ids, record.supersedes], "A record points to a missing supersede target.", ["recover the lineage from a snapshot or backup"], ["creating a replacement by guess would alter history"], "The broken lineage is preserved and reviewed."),
        limitations: ["the report names the pointer id but does not infer a replacement"],
        records: [record],
      });
    } else {
      if (target.superseded_by !== record.id || target.status !== "SUPERSEDED") {
        addFinding(state, {
          rule: "supersede_pointer_alignment",
          category: "integrity",
          severity: "critical",
          confidence: "High",
          record_ids: [record.id, target.id],
          evidence: ["replacement_pointer_reciprocal=false", `target_status_is_SUPERSEDED=${boolString(target.status === "SUPERSEDED")}`],
          detected_by: "lifecycle_integrity_v1",
          recommended_action: recommendation("inspect", [record.id, target.id], "The supersede pointer is not reciprocal or the target is not marked SUPERSEDED.", ["inspect the complete chain"], ["repairing one pointer alone can create two current claims"], "The lineage is reviewed before any change."),
          limitations: ["the audit does not choose a canonical successor"],
          records: [record, target],
        });
      }
      if (!hasLink(state, record.id, target.id, "SUPERSEDES")) {
        addFinding(state, {
          rule: "supersede_link_missing",
          category: "stale",
          severity: "high",
          confidence: "High",
          record_ids: [record.id, target.id],
          evidence: ["records_supersede_pointers_exist=true", "SUPERSEDES_link_exists=false"],
          detected_by: "lifecycle_integrity_v1",
          recommended_action: recommendation("supersede", [record.id, target.id], "The record pointers show a replacement but the auditable lifecycle edge is absent.", ["confirm the replacement and preserve the target history", "use the validated supersede path only after re-reading both records"], ["adding a link without confirming both pointers can misstate chronology"], "The lineage has a reciprocal, auditable SUPERSEDES edge."),
          limitations: ["the recommendation is not an authorization to run lifecycle"],
          records: [record, target],
        });
      }
    }
  }
  if (record.superseded_by !== null) {
    const replacement = state.recordById.get(record.superseded_by);
    if (replacement === undefined) {
      addFinding(state, {
        rule: "superseded_by_target_missing",
        category: "integrity",
        severity: "critical",
        confidence: "High",
        record_ids: [...ids, record.superseded_by],
        evidence: ["records.superseded_by_target_exists=false"],
        detected_by: "lifecycle_integrity_v1",
        recommended_action: recommendation("inspect", [...ids, record.superseded_by], "A historical record points to a missing replacement.", ["recover the successor from a snapshot or backup"], ["inventing a successor would rewrite history"], "The broken chain remains available for review."),
        limitations: ["no replacement is inferred"],
        records: [record],
      });
    } else if (record.status !== "SUPERSEDED" || replacement.supersedes !== record.id) {
      addFinding(state, {
        rule: "superseded_by_alignment",
        category: "integrity",
        severity: "critical",
        confidence: "High",
        record_ids: [record.id, replacement.id],
        evidence: ["records.superseded_by_is_reciprocal=false", `record_status_is_SUPERSEDED=${boolString(record.status === "SUPERSEDED")}`],
        detected_by: "lifecycle_integrity_v1",
        recommended_action: recommendation("inspect", [record.id, replacement.id], "The superseded_by pointer disagrees with the replacement record.", ["inspect both rows and their lifecycle edge"], ["changing one pointer alone can hide or expose history incorrectly"], "The chain is reviewed before any repair."),
        limitations: ["the audit does not infer which pointer is authoritative"],
        records: [record, replacement],
      });
    }
  }
  const meta = state.metaById.get(record.id);
  const lifecycle = text(meta?.lifecycle_status);
  if (record.status === "SUPERSEDED" && record.superseded_by === null) {
    addFinding(state, {
      rule: "superseded_without_successor",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: ids,
      evidence: ["records.status=SUPERSEDED", "superseded_by_present=false"],
      detected_by: "lifecycle_integrity_v1",
      recommended_action: recommendation("inspect", ids, "A SUPERSEDED record has no successor pointer.", ["locate the replacement or prove the status was written out of band"], ["making it active would erase a historical status decision"], "The status and lineage are reconciled by a reviewed operation."),
      limitations: ["the audit never changes records.status"],
      records: [record],
    });
  }
  if (record.status === "SUPERSEDED" && lifecycle !== "SUPERSEDED") {
    addFinding(state, {
      rule: "superseded_lifecycle_mismatch",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["records.status=SUPERSEDED", `record_meta.lifecycle_status_is_SUPERSEDED=${boolString(lifecycle === "SUPERSEDED")}`],
      detected_by: "lifecycle_integrity_v1",
      recommended_action: recommendation("inspect", ids, "Evidence status and lifecycle status disagree for a superseded record.", ["inspect the supersede transaction and metadata"], ["changing lifecycle state without checking the evidence status can affect search"], "The two status vocabularies are reconciled through validated lifecycle handling."),
      limitations: ["missing record_meta is not itself an error for direct saves"],
      records: [record],
    });
  }
  if (lifecycle === "SUPERSEDED" && record.status !== "SUPERSEDED") {
    addFinding(state, {
      rule: "lifecycle_superseded_mismatch",
      category: "integrity",
      severity: "high",
      confidence: "High",
      record_ids: ids,
      evidence: ["record_meta.lifecycle_status=SUPERSEDED", "records.status_is_SUPERSEDED=false"],
      detected_by: "lifecycle_integrity_v1",
      recommended_action: recommendation("inspect", ids, "Lifecycle metadata says SUPERSEDED while the evidence status does not.", ["inspect the transition history"], ["assuming one vocabulary replaces the other can create a retrieval regression"], "The separate status meanings are reconciled by review."),
      limitations: ["records.status and lifecycle_status are deliberately separate vocabularies"],
      records: [record],
    });
  }
}

function validateCycles(state: ScanState): void {
  for (const record of state.records) {
    const path: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = record.id;
    while (cursor !== null) {
      if (seen.has(cursor)) {
        const cycle = [...path.slice(path.indexOf(cursor)), cursor];
        addFinding(state, {
          rule: "supersede_cycle",
          category: "integrity",
          severity: "critical",
          confidence: "High",
          record_ids: cycle,
          evidence: ["supersedes_pointer_cycle=true", `cycle_length=${cycle.length - 1}`],
          detected_by: "lifecycle_integrity_v1",
          recommended_action: recommendation("inspect", cycle, "Supersede pointers form a cycle, so no current lineage can be selected safely.", ["inspect every edge in the cycle"], ["breaking a cycle by guessing a winner destroys history"], "A human resolves the cycle using authoritative evidence."),
          limitations: ["the audit reports the cycle but never rewrites pointers"],
          records: cycle.map((id) => state.recordById.get(id)).filter((value): value is AuditRecord => value !== undefined),
        });
        break;
      }
      seen.add(cursor);
      path.push(cursor);
      cursor = state.recordById.get(cursor)?.supersedes ?? null;
    }
  }
}

function analyzeDuplicates(state: ScanState): void {
  const ordered = [...state.records].sort((a, b) => a.id.localeCompare(b.id));
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const a = ordered[i]!;
      const b = ordered[j]!;
      if (a.project !== b.project || a.kind !== b.kind) continue;
      const metaA = state.metaById.get(a.id);
      const metaB = state.metaById.get(b.id);
      if (hasLink(state, a.id, b.id, "DUPLICATES")) continue;
      if (opposingAxis(a, b) !== null) continue;
      const exact = foldForEquality(`${a.title} ${a.body}`) === foldForEquality(`${b.title} ${b.body}`);
      const lifecycleLink = hasLifecycleLink(state, a.id, b.id);
      const compatible = !lifecycleLink && a.status === b.status && dateWindow(metaA) === dateWindow(metaB) && provenanceSignature(state.provenanceById.get(a.id)) === provenanceSignature(state.provenanceById.get(b.id));
      if (exact) {
        const action: MaintenanceAction = compatible && a.status !== "SUPERSEDED" && b.status !== "SUPERSEDED" && foldText(a.title) === foldText(b.title) && foldText(a.body) === foldText(b.body) ? "merge" : "inspect";
        addFinding(state, {
          rule: compatible ? "exact_duplicate_compatible" : "exact_content_metadata_difference",
          category: compatible ? "exact_duplicate" : "possible_duplicate",
          severity: compatible ? "medium" : "low",
          confidence: "High",
          record_ids: [a.id, b.id],
          evidence: ["normalized_title_body_equal=true", `metadata_compatible=${boolString(compatible)}`, `lifecycle_link_present=${boolString(lifecycleLink)}`, `same_project=true`, `same_kind=true`, `scope=${scopeCategory(a.project)}`],
          detected_by: "dedup_exact_v1",
          recommended_action: recommendation(action, [a.id, b.id], compatible ? "The records carry identical normalized content under compatible conditions." : "The records carry identical normalized content, but lifecycle or metadata conditions differ.", ["read both full records", "confirm that time bounds, provenance, and lifecycle links do not express different claims", ...(action === "merge" ? ["verify mergeRecords folded title/body precondition"] : [])], ["merging different conditions can erase a valid historical distinction"], action === "merge" ? "One canonical record remains and the duplicate is preserved through the validated merge lifecycle." : "A human decides whether the identical text represents one claim or separate contexts."),
          limitations: ["text identity is not proof that the records may be deleted", "semantic equivalence is not inferred"],
          records: [a, b],
        });
        continue;
      }
      if (!currentClaim(a, metaA) || !currentClaim(b, metaB)) continue;
      if (!titlesRelated(a.title, b.title)) continue;
      const termsA = claimTerms(a);
      const termsB = claimTerms(b);
      const lexical = lexicalOverlap(termsA, termsB);
      const jaccard = tokenJaccard(termsA, termsB);
      if (lexical >= DEDUP_THRESHOLDS.lexical && jaccard >= DEDUP_THRESHOLDS.tokenJaccard) {
        addFinding(state, {
          rule: "lexical_near_duplicate",
          category: "possible_duplicate",
          severity: "low",
          confidence: "Medium",
          record_ids: [a.id, b.id],
          evidence: ["same_project=true", "same_kind=true", `lexical_overlap=${lexical.toFixed(3)}`, `token_jaccard=${jaccard.toFixed(3)}`, "normalized_content_equal=false"],
          detected_by: "dedup_lexical_v1",
          recommended_action: recommendation("inspect", [a.id, b.id], "The records share a high measured lexical overlap but are not identical.", ["compare conditions, versions, validity windows, and provenance"], ["lexical similarity alone cannot establish semantic equivalence"], "The records are either kept separate or consolidated only after human confirmation."),
          limitations: ["no embeddings or external model are used", "the pair is a candidate, not a proven duplicate"],
          records: [a, b],
        });
      }
    }
  }
}

function analyzeConflicts(state: ScanState): void {
  const current = state.records.filter((record) => currentClaim(record, state.metaById.get(record.id)));
  for (const pair of findConflicts(current.map((record) => ({
    id: record.id,
    title: record.title,
    body: record.body,
    kind: record.kind,
    project: record.project,
    status: record.status,
  })))) {
    const a = state.recordById.get(pair.a);
    const b = state.recordById.get(pair.b);
    if (a === undefined || b === undefined || hasLink(state, a.id, b.id, "CONTRADICTS")) continue;
    addFinding(state, {
      rule: "opposing_markers_high_overlap",
      category: "conflict",
      severity: "high",
      confidence: "Medium",
      record_ids: [a.id, b.id],
      evidence: ["same_project=true", "same_kind=true", `lexical_overlap=${pair.lexical.toFixed(3)}`, `conflict_axis=${pair.reason}`, "both_records_are_current_claims=true"],
      detected_by: "conflict_markers_v1",
      recommended_action: recommendation("inspect", [a.id, b.id], "Opposing claim markers and high overlap indicate a possible unresolved conflict.", ["read both records and their provenance", "check whether conditions or versions differ"], ["text markers do not identify the correct winner"], "A human chooses whether to supersede, retract, or preserve both context-specific claims."),
      limitations: ["conflict detection is conservative and vocabulary-based", "no semantic model is used"],
      records: [a, b],
    });
  }
}

function analyzeFreshnessAndProvenance(state: ScanState): void {
  for (const record of state.records) {
    const meta = state.metaById.get(record.id);
    const lifecycle = text(meta?.lifecycle_status);
    const provenance = state.provenanceById.get(record.id) ?? [];
    if (lifecycle !== undefined && lifecycle !== null && lifecycle !== "ACTIVE" && provenance.length === 0) {
      addFinding(state, {
        rule: "lifecycle_without_provenance",
        category: "provenance",
        severity: "medium",
        confidence: "Medium",
        record_ids: [record.id],
        evidence: [`lifecycle_status=${lifecycle}`, "transition_provenance_rows=0"],
        detected_by: "provenance_lifecycle_v1",
        recommended_action: recommendation("reinforce", [record.id], "A non-active lifecycle state has no recorded provenance row for the transition.", ["confirm the original lifecycle event and source", "use reinforce only for independent evidence"], ["adding provenance without the original source can create a false audit trail"], "The lifecycle state is explained or independently evidenced."),
        limitations: ["legacy rows may predate lifecycle provenance", "absence is a signal, not proof of an invalid transition"],
        records: [record],
      });
    }
    if (meta === undefined) continue;
    const validUntil = text(meta.valid_until);
    const validFrom = text(meta.valid_from);
    const implied = lifecycleFromDates(validFrom, validUntil, state.now);
    if (validUntil !== null && safeDate(validUntil) !== null && implied === "EXPIRED" && currentClaim(record, meta)) {
      addFinding(state, {
        rule: "validity_window_expired",
        category: "stale",
        severity: "medium",
        confidence: "High",
        record_ids: [record.id],
        evidence: ["valid_until_is_in_the_past=true", "lifecycle_status=ACTIVE", "record_status_not_SUPERSEDED=true"],
        detected_by: "freshness_window_v1",
        recommended_action: recommendation("archive", [record.id], "An explicit validity window has expired while the claim still appears current.", ["confirm that the window was intentional", "if a newer claim exists, inspect a supersede path"], ["age alone is not evidence that a record is false", "archiving removes it from ordinary retrieval"], "The record is archived only after a human confirms the validity window."),
        limitations: ["the audit does not change lifecycle_status", "historical retrieval may still need this record"],
        records: [record],
      });
    }
    if ((validFrom !== null && safeDate(validFrom) === null) || (validUntil !== null && safeDate(validUntil) === null)) {
      addFinding(state, {
        rule: "validity_window_unparseable",
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: [record.id],
        evidence: ["validity_window_parseable=false"],
        detected_by: "freshness_window_v1",
        recommended_action: recommendation("inspect", [record.id], "A declared validity boundary cannot be parsed, so freshness cannot determine its lifecycle meaning.", ["recover the original timestamp format"], ["guessing a date may hide a valid or expired claim"], "The date is corrected or documented as legacy before any lifecycle action."),
        limitations: ["no timestamp value is included in the report"],
        records: [record],
      });
    }
    if (validFrom !== null && safeDate(validFrom) !== null && safeDate(state.now) !== null && (safeDate(state.now) as number) < (safeDate(validFrom) as number) && currentClaim(record, meta)) {
      addFinding(state, {
        rule: "validity_window_not_started",
        category: "stale",
        severity: "low",
        confidence: "High",
        record_ids: [record.id],
        evidence: ["valid_from_is_in_the_future=true", "lifecycle_status=ACTIVE"],
        detected_by: "freshness_window_v1",
        recommended_action: recommendation("inspect", [record.id], "The claim's declared validity window has not started, but the lifecycle metadata is ACTIVE.", ["confirm whether the record is intended for a future rollout"], ["archiving a future record would lose planned context"], "The future window is documented or its lifecycle state is reviewed."),
        limitations: ["the schema has no separate NOT_YET_ACTIVE lifecycle state"],
        records: [record],
      });
    }
  }
}

function analyzeEfficiency(state: ScanState): void {
  for (const record of state.records) {
    const chars = Array.from(record.body).length;
    if (chars > LARGE_BODY_CHARS) {
      addFinding(state, {
        rule: "large_body_signal",
        category: "inefficient",
        severity: "low",
        confidence: "Low",
        record_ids: [record.id],
        evidence: [`body_chars_above_threshold=true`, `body_chars_bucket=${Math.ceil(chars / 1000) * 1000}`],
        detected_by: "maintenance_size_heuristic_v1",
        recommended_action: recommendation("inspect", [record.id], "The body is unusually large for a compact long-term memory and may deserve review.", ["check whether the detail is needed for future decisions", "preserve important context before shortening"], ["length is not proof of uselessness", "rewriting memory can lose evidence"], "The record is kept, shortened only through an explicit reviewed update, or left unchanged."),
        limitations: ["size alone does not establish redundancy or low usefulness", "the report does not include body text by default"],
        records: [record],
      });
    }
    if (TEMPORARY_MARKER_PATTERN.test(`${record.title} ${record.body}`)) {
      addFinding(state, {
        rule: "temporary_language_signal",
        category: "inefficient",
        severity: "low",
        confidence: "Low",
        record_ids: [record.id],
        evidence: ["temporary_language_marker_detected=true"],
        detected_by: "maintenance_language_heuristic_v1",
        recommended_action: recommendation("inspect", [record.id], "The text contains a marker commonly used for temporary status.", ["confirm whether the claim is intended to remain durable"], ["a marker can be descriptive rather than a lifecycle instruction"], "The record is retained or explicitly superseded/archived after review."),
        limitations: ["the matched text is not disclosed in the standard report", "this is a weak lexical signal"],
        records: [record],
      });
    }
  }
}

function runRetrievalConsistency(db: DatabaseSync, state: ScanState): MaintenanceRetrievalCheck {
  let checked = 0;
  let failures = 0;
  let eligible = 0;
  for (const record of state.records) {
    const meta = state.metaById.get(record.id);
    if (currentClaim(record, meta)) continue;
    const term = normalizeQuery(record.title).terms[0];
    if (term === undefined || record.project === "") continue;
    eligible += 1;
    try {
      const current = retrieve(db, { query: term, project: record.project, scope: "project", includeHistory: false, limit: 20 });
      checked += 1;
      if (current.hits.some((hit) => hit.id === record.id)) {
        failures += 1;
        addFinding(state, {
          rule: "history_record_in_current_search",
          category: "search_consistency",
          severity: "high",
          confidence: "High",
          record_ids: [record.id],
          evidence: ["includeHistory=false_returned_non_current_record=true"],
          detected_by: "retrieval_lifecycle_v1",
          recommended_action: recommendation("inspect", [record.id], "A non-current lifecycle record was returned by a current search.", ["reproduce with the full search query and inspect lifecycle metadata"], ["hiding history by changing ranking can mask a retrieval bug"], "The retrieval predicate is corrected only after a reproduced defect."),
          limitations: ["the check uses one deterministic title term and may be N/A for punctuation-only titles"],
          records: [record],
        });
      }
      const historical = retrieve(db, { query: term, project: record.project, scope: "project", includeHistory: true, limit: 20 });
      if (!historical.hits.some((hit) => hit.id === record.id)) {
        failures += 1;
        addFinding(state, {
          rule: "history_record_missing_from_history_search",
          category: "search_consistency",
          severity: "high",
          confidence: "High",
          record_ids: [record.id],
          evidence: ["includeHistory=true_missing_expected_record=true"],
          detected_by: "retrieval_lifecycle_v1",
          recommended_action: recommendation("inspect", [record.id], "A non-current record was not returned by the corresponding history search probe.", ["reproduce the full historical query", "inspect lifecycle status and FTS index consistency"], ["removing history from search can hide why the current state exists"], "The retrieval predicate or index is corrected only after a reproduced defect."),
          limitations: ["the probe uses the first normalized title term and a bounded limit"],
          records: [record],
        });
      }
    } catch {
      failures += 1;
      addFinding(state, {
        rule: "retrieval_probe_failed",
        category: "search_consistency",
        severity: "high",
        confidence: "High",
        record_ids: [record.id],
        evidence: ["retrieval_probe_completed=false"],
        detected_by: "retrieval_lifecycle_v1",
        recommended_action: recommendation("inspect", [record.id], "The read-only retrieval consistency probe could not complete.", ["repeat the probe on a verified copy"], ["treating an unreadable probe as a clean search result hides uncertainty"], "The database or retrieval path is reviewed before a maintenance conclusion is accepted."),
        limitations: ["the underlying exception is not copied into the report"],
        records: [record],
      });
    }
  }
  if (eligible === 0) return { status: "N/A", checked: 0, failures: 0, detail: "no non-current record had a usable title term" };
  if (failures > 0) return { status: "FAIL", checked, failures, detail: "at least one current-search lifecycle check returned an unexpected result" };
  if (checked === 0) return { status: "INCONCLUSIVE", checked, failures, detail: "all lifecycle checks were unable to produce a bounded result" };
  return { status: "PASS", checked, failures: 0, detail: "non-current records were excluded from current retrieval in checked cases" };
}

function checkIntegrityPragmas(db: DatabaseSync, state: ScanState): void {
  const foreignRows = db.prepare("PRAGMA foreign_key_check").all() as Array<Record<string, unknown>>;
  for (const row of foreignRows) {
    const table = text(row.table) ?? "unknown";
    addFinding(state, {
      rule: "sqlite_foreign_key_check",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: [],
      evidence: [`foreign_key_check_failed_table=${table}`],
      detected_by: "sqlite_foreign_key_check_v1",
      recommended_action: recommendation("inspect", [], "SQLite reported a foreign-key violation.", ["inspect the reported table and row using a separate read-only tool"], ["repairing an orphan can destroy evidence"], "The database is repaired only through an explicit reviewed migration."),
      limitations: ["SQLite reports a table/row reference, not the intended replacement"],
    });
  }
  const integrity = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
  const result = integrity?.integrity_check;
  if (result !== "ok") {
    addFinding(state, {
      rule: "sqlite_integrity_check",
      category: "integrity",
      severity: "critical",
      confidence: "High",
      record_ids: [],
      evidence: ["sqlite_integrity_check=not_ok"],
      detected_by: "sqlite_integrity_check_v1",
      recommended_action: recommendation("inspect", [], "SQLite integrity_check did not return ok.", ["make a verified backup before any repair"], ["running migrations or vacuum against the live file is unsafe"], "The SQLite file is repaired only through a separately reviewed recovery procedure."),
      limitations: ["the raw SQLite diagnostic is not copied into the report"],
    });
  }
}

function requiredTables(db: DatabaseSync): void {
  const required = ["records", "record_meta", "record_provenance", "record_links"];
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: unknown }>;
  const names = new Set(rows.map((row) => String(row.name ?? "")));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new BlackBirdError("MAINTENANCE_SCHEMA_INCOMPATIBLE", `maintenance requires schema ${SCHEMA_VERSION} tables: missing ${missing.join(", ")}`, { missing, required, schema_version: SCHEMA_VERSION });
  }
}

function readState(db: DatabaseSync, options: MaintenanceOptions): ScanState {
  const rawRecords = db.prepare("SELECT rowid AS __rowid, id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at, stability, source FROM records ORDER BY id, rowid").all() as RawRecord[];
  const records = rawRecords.map(parseRecord);
  const recordById = new Map<string, AuditRecord>();
  for (const record of records) {
    if (recordById.has(record.id)) {
      // Duplicate ids cannot be represented in a healthy primary key, but a
      // corrupt nullable key is still a finding rather than a reason to stop.
      continue;
    }
    recordById.set(record.id, record);
  }
  const rawMeta = db.prepare("SELECT rowid AS __rowid, record_id, last_verified_at, valid_from, valid_until, importance, declared_confidence, lifecycle_status, tier, canonical_id, cluster_id FROM record_meta ORDER BY record_id, rowid").all() as MetaRow[];
  const metaById = new Map<string, MetaRow>();
  for (const row of rawMeta) {
    const id = idFor(row.record_id, row.__rowid);
    if (!metaById.has(id)) metaById.set(id, row);
  }
  const rawProvenance = db.prepare("SELECT rowid AS __rowid, record_id, source_type, source_ref, verified_at, evidence_strength FROM record_provenance ORDER BY record_id, source_type, source_ref, rowid").all() as ProvenanceRow[];
  const provenanceById = new Map<string, ProvenanceRow[]>();
  for (const row of rawProvenance) {
    const id = idFor(row.record_id, row.__rowid);
    const bucket = provenanceById.get(id);
    if (bucket) bucket.push(row);
    else provenanceById.set(id, [row]);
  }
  const links = db.prepare("SELECT rowid AS __rowid, from_id, to_id, relation, reason, created_at FROM record_links ORDER BY from_id, to_id, relation, rowid").all() as LinkRow[];
  const now = options.now ?? new Date().toISOString();
  return { records, recordById, metaRows: rawMeta, metaById, provenanceById, links, findings: [], findingKeys: new Set(), includeExcerpts: options.includeExcerpts === true, now };
}

function reportFromState(state: ScanState, startedAt: string, completedAt: string, durationMs: number, retrievalConsistency: MaintenanceRetrievalCheck): MaintenanceReport {
  const byCategory: Record<string, number> = {};
  const byConfidence: Record<string, number> = {};
  const bySeverity: Record<string, number> = {};
  const records = new Set<string>();
  for (const finding of state.findings) {
    byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
    byConfidence[finding.confidence] = (byConfidence[finding.confidence] ?? 0) + 1;
    bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
    for (const id of finding.record_ids) records.add(id);
  }
  return {
    analyzer_version: MAINTENANCE_ANALYZER_VERSION,
    schema_version: SCHEMA_VERSION,
    status: retrievalConsistency.status === "FAIL" ? "INCONCLUSIVE" : "PASS",
    read_only: true,
    writes_performed: false,
    observability: "not_enabled",
    started_at: startedAt,
    completed_at: completedAt,
    duration_ms: Number(durationMs.toFixed(3)),
    scanned_records: state.records.length,
    scanned_meta: state.metaRows.length,
    scanned_provenance: [...state.provenanceById.values()].reduce((sum, rows) => sum + rows.length, 0),
    scanned_links: state.links.length,
    findings: state.findings,
    summary: { by_category: byCategory, by_confidence: byConfidence, by_severity: bySeverity, records_with_findings: records.size },
    retrieval_consistency: retrievalConsistency,
    warnings: [
      "Findings are recommendations for human review; no lifecycle or record mutation was attempted.",
      "Age and body size are signals, not proof that a memory is false or useless.",
      "The standard report omits memory text, provenance references, project names, paths, and lifecycle reasons.",
      ...(state.includeExcerpts ? ["Sensitive excerpts were explicitly requested and are present in this report."] : []),
    ],
  };
}

/** Open and audit one explicitly named database. No fallback path exists. */
export function auditDatabase(dbPath: string, options: MaintenanceOptions = {}): MaintenanceReport {
  if (typeof dbPath !== "string" || dbPath.trim() === "") {
    throw new BlackBirdError("MAINTENANCE_DB_REQUIRED", "maintenance requires an explicit --db path; it never falls back to data/blackbird.db");
  }
  const path = resolve(dbPath);
  if (!existsSync(path)) throw new BlackBirdError("MAINTENANCE_DB_NOT_FOUND", "the explicitly requested maintenance database does not exist", { path });
  if (!statSync(path).isFile()) throw new BlackBirdError("MAINTENANCE_DB_NOT_FILE", "the explicitly requested maintenance path is not a file", { path });
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let db: DatabaseSync | null = null;
  let input: ReadOnlySnapshotInput | null = null;
  let primaryError: unknown = null;
  try {
    // A live WAL/SHM pair is copied before opening. SQLite updates WAL
    // shared-memory read marks even for mode=ro connections, so opening the
    // caller's files directly would violate the audit's strict read-only
    // guarantee. `prepareAuditInput` also refuses incomplete or unstable pairs.
    input = prepareReadOnlySnapshotInput(path);
    db = new DatabaseSync(readonlySqliteUrl(input), { readOnly: true });
    // query_only is a connection guard in addition to readOnly. It does not
    // alter the database file and makes accidental writes fail explicitly.
    db.exec("PRAGMA query_only = ON");
    assertSchemaReady(db, path);
    requiredTables(db);
    const state = readState(db, options);
    for (const record of state.records) validateRecord(state, record);
    const metaRows = db.prepare("SELECT rowid AS __rowid, record_id, last_verified_at, valid_from, valid_until, importance, declared_confidence, lifecycle_status, tier, canonical_id, cluster_id FROM record_meta ORDER BY record_id, rowid").all() as MetaRow[];
    for (const meta of metaRows) validateMeta(state, meta);
    const metaCounts = new Map<string, number>();
    for (const meta of metaRows) {
      const id = idFor(meta.record_id, meta.__rowid);
      metaCounts.set(id, (metaCounts.get(id) ?? 0) + 1);
    }
    for (const [id, count] of metaCounts) {
      if (count <= 1) continue;
      const record = state.recordById.get(id);
      addFinding(state, {
        rule: "duplicate_record_meta_rows",
        category: "integrity",
        severity: "high",
        confidence: "High",
        record_ids: record === undefined ? [id] : [record.id],
        evidence: ["record_meta_rows_above_one=true", `record_meta_row_count=${count}`],
        detected_by: "record_meta_integrity_v1",
        recommended_action: recommendation("inspect", record === undefined ? [id] : [record.id], "More than one metadata row resolves to the same record key, so freshness and lifecycle reads are ambiguous.", ["inspect the duplicate rows without deleting either value", "confirm which metadata state is authoritative"], ["choosing one row by age can hide a lifecycle transition"], "The duplicate metadata is reconciled through a reviewed repair while preserving the original evidence."),
        limitations: ["the audit does not expose metadata values in the standard report"],
        records: record === undefined ? undefined : [record],
      });
    }
    for (const row of db.prepare("SELECT rowid AS __rowid, record_id, source_type, source_ref, verified_at, evidence_strength FROM record_provenance ORDER BY record_id, source_type, source_ref, rowid").all() as ProvenanceRow[]) validateProvenance(state, row);
    const duplicateNullKeys = new Set<string>();
    const provenanceSeen = new Map<string, number>();
    for (const rows of state.provenanceById.values()) {
      for (const row of rows) {
        if (!isSourceType(row.source_type) || row.source_ref !== null && row.source_ref !== undefined) continue;
        const key = `${idFor(row.record_id, row.__rowid)}|${String(row.source_type)}`;
        const count = (provenanceSeen.get(key) ?? 0) + 1;
        provenanceSeen.set(key, count);
        if (count > 1) duplicateNullKeys.add(key);
      }
    }
    for (const key of duplicateNullKeys) {
      const id = key.split("|")[0]!;
      const record = state.recordById.get(id);
      addFinding(state, {
        rule: "nullable_provenance_duplicate",
        category: "provenance",
        severity: "medium",
        confidence: "High",
        record_ids: [id],
        evidence: ["same_record_source_type_null_ref_count_above_one=true"],
        detected_by: "provenance_schema_v1",
        recommended_action: recommendation("inspect", [id], "SQLite allows duplicate NULL provenance references under the shipped composite key.", ["compare verification times and strengths", "retain every independently meaningful source"], ["collapsing rows may remove evidence"], "Duplicate rows are documented or consolidated through an explicit reviewed operation."),
        limitations: ["the nullable source_ref value is not included in the report"],
        records: record === undefined ? undefined : [record],
      });
    }
    for (const link of state.links) validateLink(state, link);
    for (const record of state.records) validatePointers(state, record);
    validateCycles(state);
    analyzeDuplicates(state);
    analyzeConflicts(state);
    analyzeFreshnessAndProvenance(state);
    analyzeEfficiency(state);
    checkIntegrityPragmas(db, state);
    const retrievalConsistency = runRetrievalConsistency(db, state);
    const completedAt = new Date().toISOString();
    return reportFromState(state, startedAt, completedAt, performance.now() - started, retrievalConsistency);
  } catch (error) {
    if (error instanceof BlackBirdError) {
      primaryError = error;
      throw error;
    }
    const sqliteCode = error instanceof Error && "code" in error ? String((error as Error & { code?: unknown }).code ?? "unknown") : "unknown";
    const wrapped = new BlackBirdError("MAINTENANCE_READ_FAILED", "the read-only maintenance scan could not complete", { path, sqlite_code: sqliteCode });
    primaryError = wrapped;
    throw wrapped;
  } finally {
    let cleanupFailure: { stage: "close" | "snapshot"; error: unknown } | null = null;
    if (db !== null) {
      try {
        db.close();
      } catch (error) {
        cleanupFailure = { stage: "close", error };
      }
    }
    if (input?.cleanup !== null && input?.cleanup !== undefined) {
      try {
        input.cleanup();
      } catch (error) {
        if (cleanupFailure === null) cleanupFailure = { stage: "snapshot", error };
      }
    }
    // Never replace the actual audit error with cleanup noise. If the audit
    // itself succeeded, surface a typed failure instead of claiming a clean
    // completion while a resource or temporary snapshot remains.
    if (primaryError === null && cleanupFailure !== null) {
      throw new BlackBirdError(
        "MAINTENANCE_READ_FAILED",
        cleanupFailure.stage === "close" ? "the read-only maintenance connection could not be closed" : "the temporary read-only maintenance snapshot could not be removed",
        { path, reason: cleanupFailure.error instanceof Error ? cleanupFailure.error.name : `${cleanupFailure.stage}_failed` },
      );
    }
  }
}

export function formatMaintenanceReport(report: MaintenanceReport): string {
  const lines = [
    `status: ${report.status}`,
    `analyzer_version: ${report.analyzer_version}`,
    `schema_version: ${report.schema_version}`,
    `read_only: ${String(report.read_only)}`,
    `writes_performed: ${String(report.writes_performed)}`,
    `records: ${report.scanned_records}`,
    `meta: ${report.scanned_meta}`,
    `provenance: ${report.scanned_provenance}`,
    `links: ${report.scanned_links}`,
    `findings: ${report.findings.length}`,
    `duration_ms: ${report.duration_ms}`,
    `retrieval_consistency: ${report.retrieval_consistency.status} (${report.retrieval_consistency.detail})`,
    "",
    "## Findings by category",
    "",
    JSON.stringify(report.summary.by_category),
    "",
    "## Findings by confidence",
    "",
    JSON.stringify(report.summary.by_confidence),
    "",
    "## Recommendations",
    "",
  ];
  for (const finding of report.findings) {
    lines.push(`- ${finding.finding_id}: ${finding.category}/${finding.severity}/${finding.confidence} records=${finding.record_ids.join(",") || "N/A"}`);
    lines.push(`  evidence: ${finding.evidence.join("; ")}`);
    lines.push(`  action: ${finding.recommended_action.action}`);
  }
  return lines.join("\n") + "\n";
}

export function formatMaintenanceMarkdown(report: MaintenanceReport): string {
  const lines = [
    "# Controlled Memory Maintenance V1",
    "",
    `- Status: **${report.status}**`,
    `- Analyzer: \`${report.analyzer_version}\``,
    `- Schema: \`${report.schema_version}\``,
    `- Read-only: **${String(report.read_only)}**`,
    `- Writes performed: **${String(report.writes_performed)}**`,
    `- Scanned records: **${report.scanned_records}**`,
    `- Duration: **${report.duration_ms} ms**`,
    `- Retrieval consistency: **${report.retrieval_consistency.status}** (${report.retrieval_consistency.detail})`,
    "",
    "## Summary",
    "",
    `- Findings: ${report.findings.length}`,
    `- Records with findings: ${report.summary.records_with_findings}`,
    `- By category: \`${JSON.stringify(report.summary.by_category)}\``,
    `- By confidence: \`${JSON.stringify(report.summary.by_confidence)}\``,
    "",
    "## Findings",
    "",
  ];
  for (const finding of report.findings) {
    lines.push(`### ${finding.finding_id}`);
    lines.push(`- Category: \`${finding.category}\``);
    lines.push(`- Severity: \`${finding.severity}\``);
    lines.push(`- Confidence: **${finding.confidence}**`);
    lines.push(`- Records: ${finding.record_ids.length > 0 ? finding.record_ids.map((id) => `\`${id}\``).join(", ") : "N/A"}`);
    lines.push(`- Evidence: ${finding.evidence.join("; ")}`);
    lines.push(`- Action: **${finding.recommended_action.action}**; ${finding.recommended_action.rationale}`);
    lines.push(`- Preconditions: ${finding.recommended_action.preconditions.join("; ")}`);
    lines.push(`- Risks: ${finding.recommended_action.risks.join("; ")}`);
    lines.push(`- Limitations: ${finding.limitations.join("; ")}`);
    if (finding.excerpts !== undefined) lines.push(`- Excerpts: ${JSON.stringify(finding.excerpts)}`);
    lines.push("");
  }
  lines.push("## Warnings", "", ...report.warnings.map((warning) => `- ${warning}`), "");
  return lines.join("\n");
}

export function maintenanceRecommendations(report: MaintenanceReport): Array<MaintenanceFinding["recommended_action"] & { finding_id: string; category: MaintenanceCategory; confidence: MaintenanceConfidence; limitations: string[] }> {
  return report.findings.map((finding) => ({
    ...finding.recommended_action,
    finding_id: finding.finding_id,
    category: finding.category,
    confidence: finding.confidence,
    limitations: finding.limitations,
  }));
}
