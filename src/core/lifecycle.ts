/**
 * Explicit memory lifecycle operations.
 *
 * The content table remains the source of truth for record bodies and evidence
 * status. Lifecycle state lives in the existing cluster side tables: meta marks
 * whether a row is current, provenance carries the reason/source for a
 * transition, and links retain relationships between records. No operation
 * deletes a record.
 */

import type { DatabaseSync } from "node:sqlite";

import {
  EVIDENCE_STRENGTH_MAX_EXCLUSIVE,
  isEvidenceStrength,
  isLinkRelation,
  isLifecycleStatus,
  isSourceType,
  isWritableEvidenceStrength,
  strengthForSourceType,
  type LifecycleStatus,
  type ProvenanceInput,
  type SourceType,
} from "./cluster-meta.ts";
import { fail, withTransaction } from "./store.ts";
import {
  DIRECT_SAVE_KINDS,
  getRecord,
  saveRecord,
  type DirectSaveKind,
  type SaveRecordResult,
  type StoredRecord,
} from "./records.ts";
import { foldText } from "./normalize.ts";
import { isoTimestamp, sha256Hex } from "./text.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";

export const LIFECYCLE_OPERATIONS = Object.freeze([
  "reinforce",
  "supersede",
  "retract",
  "merge",
  "archive",
] as const);
export type LifecycleOperation = (typeof LIFECYCLE_OPERATIONS)[number];

export interface LifecycleView {
  record: StoredRecord;
  meta: Record<string, unknown> | null;
  provenance: unknown[];
  links: unknown[];
}

export interface ReinforceInput {
  recordId: string;
  sourceType: SourceType;
  sourceRef?: string | null;
  verifiedAt?: string | null;
  evidenceStrength?: number | undefined;
}

export interface SupersedeInput {
  recordId: string;
  title: string;
  body: string;
  kind?: string | undefined;
  project?: string | undefined;
  status?: string | undefined;
  evidence?: string | undefined;
  meta?: Record<string, unknown> | undefined;
  sessionId?: string | null | undefined;
}

export interface RetireInput {
  recordId: string;
  reason: string;
  sourceType?: SourceType | undefined;
  sourceRef?: string | null | undefined;
  verifiedAt?: string | null | undefined;
  evidenceStrength?: number | undefined;
  relatedRecordId?: string | null | undefined;
}

export interface MergeInput {
  canonicalId: string;
  duplicateId: string;
  reason: string;
  sourceType?: SourceType | undefined;
  sourceRef?: string | null | undefined;
}

export interface LifecycleResult {
  operation: LifecycleOperation;
  changed: boolean;
  record: StoredRecord;
  related_record_id: string | null;
  lifecycle_status: LifecycleStatus | null;
  provenance_added: boolean;
  link_added: boolean;
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail("RECORD_ID_REQUIRED", `${field} must be a non-empty record id`, { field });
  }
  return value;
}

function requireReason(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") fail("LIFECYCLE_REASON_REQUIRED", "reason must be non-empty", { field: "reason" });
  if (value.length > 2000) fail("LIFECYCLE_REASON_TOO_LONG", "reason must be at most 2000 characters", { field: "reason", max: 2000 });
  return value.trim();
}

function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail("LIFECYCLE_FIELD_INVALID", `${field} must be a string or null`, { field });
  return value;
}

function requireTables(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('record_meta','record_provenance','record_links')")
    .all() as Array<{ name: string }>;
  const names = new Set(rows.map((row) => String(row.name)));
  if (!["record_meta", "record_provenance", "record_links"].every((name) => names.has(name))) {
    fail("LIFECYCLE_UNAVAILABLE", "lifecycle operations require schema v3 cluster metadata tables", {
      required: ["record_meta", "record_provenance", "record_links"],
    });
  }
}

function currentRecord(db: DatabaseSync, id: string): StoredRecord {
  const record = getRecord(db, requireId(id, "recordId"));
  if (record === null) fail("RECORD_NOT_FOUND", `no record with id ${id}`, { id });
  return record;
}

function ensureMeta(db: DatabaseSync, id: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO record_meta
       (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
     VALUES (?,NULL,NULL,NULL,0.5,0.5,'ACTIVE','L1',?,?)`,
  ).run(id, id, id);
}

function metaStatus(db: DatabaseSync, id: string): LifecycleStatus {
  const row = db.prepare("SELECT lifecycle_status FROM record_meta WHERE record_id = ?").get(id) as { lifecycle_status?: unknown } | undefined;
  if (row === undefined) return "ACTIVE";
  if (!isLifecycleStatus(row.lifecycle_status)) fail("LIFECYCLE_STATUS_CORRUPT", `record ${id} has an invalid lifecycle status`, { id, lifecycle_status: row.lifecycle_status });
  return row.lifecycle_status;
}

function transitionRef(operation: LifecycleOperation, reason: string, sourceRef: string | null | undefined): string {
  const explicit = sourceRef === undefined || sourceRef === null || sourceRef === "" ? null : sourceRef;
  return `lifecycle:${operation}:${explicit ?? "auto"}:${reason}`;
}

function validateProvenance(input: {
  sourceType: SourceType | undefined;
  sourceRef?: string | null | undefined;
  verifiedAt?: string | null | undefined;
  evidenceStrength?: number | undefined;
}): { sourceType: SourceType; sourceRef: string | null; verifiedAt: string | null; evidenceStrength: number } {
  const sourceType = input.sourceType ?? "system";
  if (!isSourceType(sourceType)) fail("SOURCE_TYPE_INVALID", `source_type ${String(sourceType)} is invalid`, { source_type: sourceType });
  const sourceRef = optionalText(input.sourceRef, "source_ref");
  const verifiedAt = optionalText(input.verifiedAt, "verified_at");
  const evidenceStrength = input.evidenceStrength === undefined ? strengthForSourceType(sourceType) : input.evidenceStrength;
  if (!isEvidenceStrength(evidenceStrength)) {
    fail("EVIDENCE_STRENGTH_INVALID", `evidence_strength must be a finite number in [0,1)`, { evidence_strength: input.evidenceStrength });
  }
  if (input.evidenceStrength !== undefined && !isWritableEvidenceStrength(input.evidenceStrength)) {
    fail("EVIDENCE_STRENGTH_NOT_MAXIMAL", `evidence_strength must be below ${EVIDENCE_STRENGTH_MAX_EXCLUSIVE}`, { evidence_strength: input.evidenceStrength });
  }
  return { sourceType, sourceRef, verifiedAt, evidenceStrength };
}

function addProvenanceTx(db: DatabaseSync, id: string, input: ProvenanceInput): boolean {
  const existing = db
    .prepare("SELECT verified_at, evidence_strength FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS ?")
    .get(id, input.source_type, input.source_ref ?? null) as { verified_at?: unknown; evidence_strength?: unknown } | undefined;
  const strength = input.evidence_strength ?? strengthForSourceType(input.source_type);
  if (!isEvidenceStrength(strength) || strength >= EVIDENCE_STRENGTH_MAX_EXCLUSIVE) fail("EVIDENCE_STRENGTH_INVALID", "invalid provenance strength", { evidence_strength: strength });
  if (input.source_ref === undefined || input.source_ref === null) {
    db.prepare("DELETE FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS NULL").run(id, input.source_type);
  }
  db.prepare(
    `INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength)
     VALUES(?,?,?,?,?)
     ON CONFLICT(record_id,source_type,source_ref) DO UPDATE SET verified_at=excluded.verified_at,evidence_strength=excluded.evidence_strength`,
  ).run(id, input.source_type, input.source_ref ?? null, input.verified_at ?? null, strength);
  return existing === undefined || String(existing.verified_at ?? "") !== String(input.verified_at ?? "") || Number(existing.evidence_strength) !== strength;
}

function addProvenanceIfMissingTx(db: DatabaseSync, id: string, input: ProvenanceInput): boolean {
  const existing = db
    .prepare("SELECT 1 FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS ?")
    .get(id, input.source_type, input.source_ref ?? null);
  if (existing !== undefined) return false;
  return addProvenanceTx(db, id, input);
}

/**
 * Copy an already stored provenance row without applying the caller write
 * policy again. The nullable source_ref column is part of the declared key,
 * but SQLite treats NULL values as distinct, so the normal ON CONFLICT clause
 * is not idempotent for that case. Stored rows are validated on read and then
 * replaced explicitly when their reference is NULL, preserving even legacy
 * rows whose strength is exactly 1.
 */
function copyProvenanceTx(db: DatabaseSync, id: string, row: Record<string, unknown>): boolean {
  const sourceType = row.source_type;
  if (!isSourceType(sourceType)) {
    fail("SOURCE_TYPE_CORRUPT", `record provenance has invalid source_type ${String(sourceType)}`, { record_id: id, source_type: sourceType });
  }
  const sourceRef = row.source_ref ?? null;
  const verifiedAt = row.verified_at ?? null;
  const strength = row.evidence_strength;
  if (!isEvidenceStrength(strength)) {
    fail("EVIDENCE_STRENGTH_CORRUPT", `record provenance has invalid evidence_strength ${String(strength)}`, { record_id: id, evidence_strength: strength });
  }
  const existing = db
    .prepare("SELECT verified_at, evidence_strength FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS ?")
    .get(id, sourceType, sourceRef) as { verified_at?: unknown; evidence_strength?: unknown } | undefined;
  if (sourceRef === null) {
    db.prepare("DELETE FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS NULL").run(id, sourceType);
  }
  db.prepare(
    `INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength)
     VALUES(?,?,?,?,?)
     ON CONFLICT(record_id,source_type,source_ref) DO UPDATE SET verified_at=excluded.verified_at,evidence_strength=excluded.evidence_strength`,
  ).run(id, sourceType, sourceRef, verifiedAt, strength);
  return existing === undefined || String(existing.verified_at ?? "") !== String(verifiedAt ?? "") || Number(existing.evidence_strength) !== strength;
}

function addLinkTx(db: DatabaseSync, fromId: string, toId: string, relation: string, reason: string, now: string): boolean {
  const before = db.prepare("SELECT 1 AS present FROM record_links WHERE from_id=? AND to_id=? AND relation=?").get(fromId, toId, relation) !== undefined;
  db.prepare(
    `INSERT INTO record_links(from_id,to_id,relation,reason,created_at) VALUES(?,?,?,?,?)
     ON CONFLICT(from_id,to_id,relation) DO UPDATE SET reason=excluded.reason`,
  ).run(fromId, toId, relation, reason, now);
  return !before;
}

/**
 * Move an edge touching a merged duplicate onto the canonical record while
 * retaining its direction, relation, reason and original creation time.
 *
 * The duplicate row remains in the database, so its original edge is kept for
 * audit. A copied edge is only a projection for callers that follow the
 * canonical record. Self-edges created by replacing the duplicate endpoint
 * with the canonical endpoint are intentionally skipped.
 */
function copyLinkFromDuplicateTx(db: DatabaseSync, duplicateId: string, canonicalId: string, row: Record<string, unknown>): boolean {
  const fromId = String(row.from_id) === duplicateId ? canonicalId : String(row.from_id);
  const toId = String(row.to_id) === duplicateId ? canonicalId : String(row.to_id);
  if (fromId === toId) return false;
  const relation = row.relation;
  if (!isLinkRelation(relation)) {
    fail("RELATION_CORRUPT", `record link ${String(row.from_id)} -> ${String(row.to_id)} has an invalid relation`, {
      from_id: row.from_id,
      to_id: row.to_id,
      relation,
    });
  }
  const before = db.prepare("SELECT 1 FROM record_links WHERE from_id=? AND to_id=? AND relation=?").get(fromId, toId, relation) !== undefined;
  db.prepare(
    `INSERT INTO record_links(from_id,to_id,relation,reason,created_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(from_id,to_id,relation) DO UPDATE SET reason=excluded.reason`,
  ).run(fromId, toId, relation, row.reason ?? null, row.created_at ?? isoTimestamp());
  return !before;
}

function setLifecycleTx(db: DatabaseSync, id: string, status: LifecycleStatus): boolean {
  ensureMeta(db, id);
  const before = metaStatus(db, id);
  db.prepare("UPDATE record_meta SET lifecycle_status=? WHERE record_id=?").run(status, id);
  return before !== status;
}

/**
 * Lifecycle owns a few metadata tables that are also context dependencies.
 * Emit through the existing V23 ledger while the caller's transaction is
 * open; on pre-V23 databases this is intentionally a no-op.
 */
function emitRecordMutationTx(db: DatabaseSync, recordId: string, operation: "CREATE" | "UPDATE" | "DELETE", payload: unknown): void {
  const owner = db.prepare("SELECT project FROM records WHERE id=?").get(recordId) as { project?: unknown } | undefined;
  if (typeof owner?.project !== "string") return;
  const fingerprint = sha256Hex(JSON.stringify({ recordId, operation, payload })).slice(0, 48);
  recordDependencyMutationIfAvailable(db, {
    eventId: `lifecycle:record:${recordId}:${fingerprint}`,
    project: owner.project,
    scope: "project",
    type: "record",
    id: recordId,
    operation,
    payload,
  });
}

function emitRelationMutationTx(
  db: DatabaseSync,
  project: string,
  fromId: string,
  toId: string,
  relation: string,
  operation: "CREATE" | "UPDATE" | "DELETE",
  payload: unknown,
): void {
  const fingerprint = sha256Hex(JSON.stringify({ fromId, toId, relation, operation, payload })).slice(0, 48);
  recordDependencyMutationIfAvailable(db, {
    eventId: `lifecycle:relation:${fromId}:${toId}:${relation}:${fingerprint}`,
    project,
    scope: "project",
    type: "relation",
    id: `${fromId}:${toId}:${relation}`,
    operation,
    payload,
  });
}

export function readLifecycle(db: DatabaseSync, recordId: string): LifecycleView {
  const record = currentRecord(db, recordId);
  requireTables(db);
  const meta = db.prepare("SELECT * FROM record_meta WHERE record_id=?").get(record.id) as Record<string, unknown> | undefined;
  const provenance = db.prepare("SELECT * FROM record_provenance WHERE record_id=? ORDER BY source_type, source_ref").all(record.id);
  const links = db.prepare("SELECT * FROM record_links WHERE from_id=? OR to_id=? ORDER BY from_id, to_id, relation").all(record.id, record.id);
  return { record, meta: meta ?? null, provenance, links };
}

export function reinforceRecord(db: DatabaseSync, input: ReinforceInput): LifecycleResult {
  const record = currentRecord(db, input.recordId);
  requireTables(db);
  const proof = validateProvenance(input);
  const now = proof.verifiedAt ?? null;
  return withTransaction(db, () => {
    ensureMeta(db, record.id);
    const provenanceAdded = addProvenanceTx(db, record.id, {
      source_type: proof.sourceType,
      source_ref: proof.sourceRef,
      verified_at: now,
      evidence_strength: proof.evidenceStrength,
    });
    if (provenanceAdded) {
      emitRecordMutationTx(db, record.id, "UPDATE", {
        operation: "reinforce",
        source_type: proof.sourceType,
        source_ref: proof.sourceRef,
        verified_at: now,
        evidence_strength: proof.evidenceStrength,
      });
    }
    return {
      operation: "reinforce" as const,
      changed: provenanceAdded,
      record: currentRecord(db, record.id),
      related_record_id: null,
      lifecycle_status: metaStatus(db, record.id),
      provenance_added: provenanceAdded,
      link_added: false,
    };
  });
}

export function supersedeRecord(db: DatabaseSync, input: SupersedeInput): LifecycleResult & { save: SaveRecordResult } {
  const target = currentRecord(db, input.recordId);
  if (target.superseded_by !== null || target.status === "SUPERSEDED") fail("ALREADY_SUPERSEDED", `record ${target.id} is already superseded`, { id: target.id });
  const project = input.project ?? target.project;
  const kind = input.kind ?? target.kind;
  if (project !== target.project || kind !== target.kind) fail("LIFECYCLE_SCOPE_MISMATCH", "a replacement must keep the target project and kind", { target_project: target.project, project, target_kind: target.kind, kind });
  const saved = saveRecord(db, {
    title: input.title,
    body: input.body,
    kind,
    project,
    status: input.status,
    evidence: input.evidence,
    meta: input.meta,
    supersedes: target.id,
    session_id: input.sessionId,
  });
  const view = readLifecycle(db, saved.record.id);
  return {
    operation: "supersede",
    changed: !saved.deduplicated,
    record: view.record,
    related_record_id: target.id,
    lifecycle_status: view.meta && isLifecycleStatus(view.meta.lifecycle_status) ? view.meta.lifecycle_status : "ACTIVE",
    provenance_added: false,
    link_added: true,
    save: saved,
  };
}

function retire(db: DatabaseSync, input: RetireInput, operation: "retract" | "archive", status: LifecycleStatus): LifecycleResult {
  const record = currentRecord(db, input.recordId);
  requireTables(db);
  const reason = requireReason(input.reason);
  const proof = validateProvenance({ sourceType: input.sourceType, sourceRef: transitionRef(operation, reason, input.sourceRef), verifiedAt: input.verifiedAt, evidenceStrength: input.evidenceStrength });
  const related = input.relatedRecordId === undefined || input.relatedRecordId === null ? null : currentRecord(db, input.relatedRecordId);
  if (related !== null && related.project !== record.project) fail("LIFECYCLE_SCOPE_MISMATCH", "related lifecycle records must share a project", { record_id: record.id, related_record_id: related.id });
  const now = isoTimestamp();
  return withTransaction(db, () => {
    const changedStatus = setLifecycleTx(db, record.id, status);
    const provenanceAdded = addProvenanceTx(db, record.id, {
      source_type: proof.sourceType,
      source_ref: proof.sourceRef,
      verified_at: proof.verifiedAt,
      evidence_strength: proof.evidenceStrength,
    });
    let linkAdded = false;
    if (related !== null) {
      const from = operation === "retract" ? related.id : record.id;
      const to = operation === "retract" ? record.id : related.id;
      linkAdded = addLinkTx(db, from, to, operation === "retract" ? "CONTRADICTS" : "REFINES", reason, now);
      if (linkAdded) emitRelationMutationTx(db, record.project, from, to, operation === "retract" ? "CONTRADICTS" : "REFINES", "CREATE", { reason });
    }
    if (changedStatus || provenanceAdded) {
      emitRecordMutationTx(db, record.id, "UPDATE", { operation, status, reason, changedStatus, provenanceAdded });
    }
    return {
      operation,
      changed: changedStatus || provenanceAdded || linkAdded,
      record: currentRecord(db, record.id),
      related_record_id: related?.id ?? null,
      lifecycle_status: metaStatus(db, record.id),
      provenance_added: provenanceAdded,
      link_added: linkAdded,
    };
  });
}

export function retractRecord(db: DatabaseSync, input: RetireInput): LifecycleResult {
  return retire(db, input, "retract", "CONTESTED");
}

export function archiveRecord(db: DatabaseSync, input: RetireInput): LifecycleResult {
  return retire(db, input, "archive", "ARCHIVED");
}

export function mergeRecords(db: DatabaseSync, input: MergeInput): LifecycleResult {
  const canonical = currentRecord(db, input.canonicalId);
  const duplicate = currentRecord(db, input.duplicateId);
  requireTables(db);
  const reason = requireReason(input.reason);
  if (canonical.id === duplicate.id) fail("MERGE_SELF_REFERENCE", "a record cannot be merged with itself", { id: canonical.id });
  if (canonical.project !== duplicate.project || canonical.kind !== duplicate.kind) fail("MERGE_SCOPE_MISMATCH", "only records in the same project and kind can be merged", { canonical_project: canonical.project, duplicate_project: duplicate.project, canonical_kind: canonical.kind, duplicate_kind: duplicate.kind });
  if (foldText(canonical.title) !== foldText(duplicate.title) || foldText(canonical.body) !== foldText(duplicate.body)) {
    fail("MERGE_NOT_IDENTICAL", "merge requires identical title and body; similar text is not sufficient", { canonical_id: canonical.id, duplicate_id: duplicate.id });
  }
  if (canonical.superseded_by !== null || duplicate.superseded_by !== null || canonical.status === "SUPERSEDED" || duplicate.status === "SUPERSEDED") fail("MERGE_HISTORY_RECORD", "superseded history cannot be merged", { canonical_id: canonical.id, duplicate_id: duplicate.id });
  const proof = validateProvenance({ sourceType: input.sourceType, sourceRef: transitionRef("merge", reason, input.sourceRef), verifiedAt: null });
  const now = isoTimestamp();
  return withTransaction(db, () => {
    ensureMeta(db, canonical.id);
    ensureMeta(db, duplicate.id);
    const alreadyArchived = metaStatus(db, duplicate.id) === "ARCHIVED";
    const linkAdded = addLinkTx(db, canonical.id, duplicate.id, "DUPLICATES", reason, now);
    if (linkAdded) emitRelationMutationTx(db, canonical.project, canonical.id, duplicate.id, "DUPLICATES", "CREATE", { reason });
    let copiedLink = false;
    const duplicateLinks = db
      .prepare("SELECT from_id,to_id,relation,reason,created_at FROM record_links WHERE from_id=? OR to_id=? ORDER BY from_id,to_id,relation")
      .all(duplicate.id, duplicate.id) as Array<Record<string, unknown>>;
    for (const row of duplicateLinks) {
      // Evaluate every row even after the first successful copy. Using ||= here
      // would short-circuit the helper and silently drop later external links.
      const copied = copyLinkFromDuplicateTx(db, duplicate.id, canonical.id, row);
      copiedLink = copiedLink || copied;
      if (copied) {
        emitRelationMutationTx(db, canonical.project, String(row.from_id) === duplicate.id ? canonical.id : String(row.from_id), String(row.to_id) === duplicate.id ? canonical.id : String(row.to_id), String(row.relation), "CREATE", { reason: row.reason ?? null, created_at: row.created_at ?? null });
      }
    }
    let provenanceAdded = false;
    const rows = db.prepare("SELECT source_type,source_ref,verified_at,evidence_strength FROM record_provenance WHERE record_id=? ORDER BY source_type,source_ref").all(duplicate.id) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const copied = copyProvenanceTx(db, canonical.id, row);
      provenanceAdded = provenanceAdded || copied;
    }
    const canonicalProofAdded = addProvenanceIfMissingTx(db, canonical.id, { source_type: proof.sourceType, source_ref: proof.sourceRef, verified_at: now, evidence_strength: proof.evidenceStrength });
    const duplicateProofAdded = addProvenanceIfMissingTx(db, duplicate.id, { source_type: proof.sourceType, source_ref: proof.sourceRef, verified_at: now, evidence_strength: proof.evidenceStrength });
    provenanceAdded = provenanceAdded || canonicalProofAdded || duplicateProofAdded;
    const changedStatus = setLifecycleTx(db, duplicate.id, "ARCHIVED");
    if (provenanceAdded || changedStatus) {
      emitRecordMutationTx(db, canonical.id, "UPDATE", { operation: "merge", counterpart: duplicate.id, provenanceAdded });
      emitRecordMutationTx(db, duplicate.id, "UPDATE", { operation: "merge", counterpart: canonical.id, changedStatus, provenanceAdded });
    }
    return {
      operation: "merge" as const,
      changed: !alreadyArchived || linkAdded || copiedLink || provenanceAdded || changedStatus,
      record: currentRecord(db, canonical.id),
      related_record_id: duplicate.id,
      lifecycle_status: metaStatus(db, duplicate.id),
      provenance_added: provenanceAdded,
      link_added: linkAdded || copiedLink,
    };
  });
}

export function isDirectSaveKind(value: unknown): value is DirectSaveKind {
  return typeof value === "string" && (DIRECT_SAVE_KINDS as readonly string[]).includes(value);
}
