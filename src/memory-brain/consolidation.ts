import type { DatabaseSync } from "node:sqlite";
import { getRecord, saveRecord, type StoredRecord } from "../core/records.ts";
import { promoteCandidates } from "../core/candidates.ts";
import type { ConsolidationReport, MemoryIdentity } from "./contracts.ts";

function normalized(value: string): string { return value.toLocaleLowerCase().replace(/\s+/gu, " ").trim(); }

const MEMORY_CLASSIFICATIONS: Readonly<Record<string, { kind: string; title: string }>> = Object.freeze({
  explicit_remember: { kind: "fact", title: "Remembered knowledge" },
  preference: { kind: "constraint", title: "User preference" },
  architecture_decision: { kind: "decision", title: "Architecture decision" },
  technical_fact: { kind: "fact", title: "Technical fact" },
  experiment_result: { kind: "fact", title: "Experiment result" },
  // Snapshot is a reserved write-only kind; acquisition normalizes it to fact.
  unfinished_task: { kind: "fact", title: "Unfinished task" },
});

function classificationOf(reason: string): { classification: string; kind: string; title: string } | null {
  const classification = reason.split(":", 1)[0]?.trim() ?? "";
  const mapping = MEMORY_CLASSIFICATIONS[classification];
  return mapping === undefined ? null : { classification, ...mapping };
}

function consolidateCandidates(db: DatabaseSync, identity: MemoryIdentity, limit: number): void {
  const candidates = db.prepare(`
    SELECT id, claim, reason, evidence_ref
    FROM knowledge_candidates
    WHERE project = ? AND promoted_record_id IS NULL AND status = 'UNPROVEN'
    ORDER BY created_at ASC, id ASC
    LIMIT ?
  `).all(identity.project, limit) as Array<{ id: string; claim: string; reason: string; evidence_ref: string | null }>;

  for (const candidate of candidates) {
    const mapping = classificationOf(candidate.reason);
    if (mapping === null) continue;

    const existing = db.prepare(`
      SELECT id FROM records
      WHERE project = ? AND kind = ? AND title = ? AND body = ?
        AND superseded_by IS NULL AND status <> 'SUPERSEDED'
      LIMIT 1
    `).get(identity.project, mapping.kind, mapping.title, candidate.claim) as { id?: unknown } | undefined;
    const record = typeof existing?.id === "string"
      ? getRecord(db, existing.id)
      : saveRecord(db, {
        kind: mapping.kind,
        project: identity.project,
        session_id: null,
        title: mapping.title,
        body: candidate.claim,
        status: "UNPROVEN",
        source: "agent",
        meta: {
          memory_brain: {
            api_version: "memory-brain.v1",
            candidate_id: candidate.id,
            classification: mapping.classification,
            ...(candidate.evidence_ref === null ? {} : { evidence_reference: candidate.evidence_ref }),
          },
        },
      }).record;
    if (record === null) continue;
    // Promotion is a candidate-to-record pointer only. The candidate remains
    // UNPROVEN and the canonical record remains subject to the evidence gate.
    promoteCandidates(db, record);
  }
}

export function consolidateMemory(db: DatabaseSync, identity: MemoryIdentity, limit = 200): ConsolidationReport {
  const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  consolidateCandidates(db, identity, boundedLimit);
  const rows = db.prepare("SELECT id FROM records WHERE project = ? AND superseded_by IS NULL AND status <> 'SUPERSEDED' ORDER BY updated_at DESC LIMIT ?").all(identity.project, boundedLimit) as Array<{ id: string }>;
  const records = rows.map((row) => getRecord(db, String(row.id))).filter((row): row is StoredRecord => row !== null);
  const duplicates: { recordId: string; duplicateOf: string }[] = [];
  const conflicts: { recordId: string; conflictWith: readonly string[] }[] = [];
  const seen = new Map<string, StoredRecord>();
  for (const record of records) {
    const key = `${record.kind}:${normalized(record.title)}:${normalized(record.body)}`;
    const prior = seen.get(key);
    if (prior !== undefined) duplicates.push({ recordId: record.id, duplicateOf: prior.id });
    else seen.set(key, record);
  }
  for (const record of records) {
    const rivals = records.filter((other) => other.id !== record.id && other.kind === record.kind && normalized(other.title) === normalized(record.title) && normalized(other.body) !== normalized(record.body));
    if (rivals.length > 0) conflicts.push({ recordId: record.id, conflictWith: rivals.map((rival) => rival.id) });
  }
  const stale = records.filter((record) => record.stability === "volatile" && record.updated_at < new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString()).map((record) => record.id);
  return { scanned: records.length, duplicates, conflicts, stale, preservedEvidence: true };
}

export class MemoryConsolidator {
  consolidate(db: DatabaseSync, identity: MemoryIdentity, limit = 200): ConsolidationReport { return consolidateMemory(db, identity, limit); }
}
