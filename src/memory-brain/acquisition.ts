import type { DatabaseSync } from "node:sqlite";
import { listCandidates, promoteCandidates, saveCandidates, type CandidateDraft, type KnowledgeCandidate } from "../core/candidates.ts";
import { getRecord, saveRecord, type StoredRecord } from "../core/records.ts";
import { sha256Hex } from "../core/text.ts";
import { hardTruncate, redactCredentials } from "../core/telemetry.ts";
import { classifyMemoryEvent } from "./classifier.ts";
import type { AcquisitionResult, CandidateDisposition, MemoryCandidate, MemoryClassification, MemoryEvent, MemoryIdentity } from "./contracts.ts";
import type { ObservabilityRuntime, SpanHandle } from "../core/observability-runtime.ts";

export interface AcquisitionStageTiming {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
}

export interface AcquisitionTimingSink {
  start(stage: string): void;
  finish(stage: string): void;
}

export interface MemoryAcquisitionOptions {
  readonly persistCanonical?: boolean;
  readonly timing?: AcquisitionTimingSink;
  readonly observability?: ObservabilityRuntime;
}

function requireIdentity(event: MemoryEvent, identity: MemoryIdentity): MemoryIdentity {
  for (const [name, value] of Object.entries(identity)) if (typeof value !== "string" || value.trim() === "") throw new TypeError(`MEMORY_IDENTITY_INVALID:${name}`);
  if (event.project !== undefined && event.project.trim() !== identity.project) throw new Error("MEMORY_PROJECT_OVERRIDE_REJECTED");
  if (event.root !== undefined && event.root.trim() !== identity.root) throw new Error("MEMORY_ROOT_OVERRIDE_REJECTED");
  if (event.session !== undefined && event.session.trim() !== identity.session) throw new Error("MEMORY_SESSION_OVERRIDE_REJECTED");
  return identity;
}

function candidateId(project: string, claim: string): string { return `mb_${Buffer.from(`${project}:${claim}`).toString("base64url").slice(0, 36)}`; }

function fold(value: string): string { return value.toLocaleLowerCase().replace(/\s+/gu, " ").trim(); }

// Candidate deduplication is on the hot acquisition path. Keep a per-database
// index so a long-running worker does not rescan every candidate for each new
// event. The first lookup for a database/project hydrates from SQLite, so a
// fresh process observes candidates already persisted before it started.
const candidateIndex = new WeakMap<DatabaseSync, Map<string, Map<string, KnowledgeCandidate>>>();

function indexedCandidate(db: DatabaseSync, project: string, claim: string): KnowledgeCandidate | undefined {
  let projects = candidateIndex.get(db);
  if (projects === undefined) {
    projects = new Map();
    candidateIndex.set(db, projects);
  }
  let entries = projects.get(project);
  if (entries === undefined) {
    entries = new Map();
    projects.set(project, entries);
    for (const item of listCandidates(db, project)) entries.set(fold(item.claim), item);
  }
  return entries.get(fold(claim));
}

function indexCandidate(db: DatabaseSync, project: string, candidate: KnowledgeCandidate): void {
  let projects = candidateIndex.get(db);
  if (projects === undefined) {
    projects = new Map();
    candidateIndex.set(db, projects);
  }
  let entries = projects.get(project);
  if (entries === undefined) {
    entries = new Map();
    projects.set(project, entries);
  }
  entries.set(fold(candidate.claim), candidate);
}

function safeText(value: string, max: number): string {
  return hardTruncate(redactCredentials(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()), max);
}

function metadataHash(value: Record<string, unknown> | undefined): string | undefined {
  if (value === undefined) return undefined;
  try { return sha256Hex(JSON.stringify(value)).slice(0, 24); } catch { return "invalid"; }
}

function safeEvent(event: MemoryEvent): MemoryEvent {
  const evidence = event.evidence === undefined ? undefined : {
    ...event.evidence,
    ...(event.evidence.reference === undefined ? {} : { reference: safeText(event.evidence.reference, 300) }),
    ...(event.evidence.text === undefined ? {} : { text: safeText(event.evidence.text, 1_000) }),
  };
  return {
    ...event,
    text: safeText(event.text, 6_000),
    ...(event.title === undefined ? {} : { title: safeText(event.title, 120) }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(metadataHash(event.metadata) === undefined ? {} : { metadata: { memory_event_hash: metadataHash(event.metadata) } }),
  };
}

function acquireMemoryImpl(db: DatabaseSync, identity: MemoryIdentity, event: MemoryEvent, options: MemoryAcquisitionOptions = {}): AcquisitionResult {
  const timing = options.timing;
  timing?.start("adapter");
  let normalizedEvent: MemoryEvent;
  try {
    requireIdentity(event, identity);
    normalizedEvent = safeEvent(event);
  } finally {
    timing?.finish("adapter");
  }

  timing?.start("classification");
  const classified = classifyMemoryEvent(normalizedEvent);
  timing?.finish("classification");
  if (classified.disposition === "REJECT") return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: classified.reason };

  timing?.start("deduplication");
  const existingCandidate = indexedCandidate(db, identity.project, classified.claim);
  const existingCanonical = db.prepare(
    `SELECT id FROM records
     WHERE project = ? AND kind = ? AND title = ? AND body = ?
       AND superseded_by IS NULL AND status <> 'SUPERSEDED'
     LIMIT 1`,
  ).get(identity.project, classified.kind === "snapshot" ? "fact" : classified.kind, classified.title, classified.claim) as { id?: unknown } | undefined;
  timing?.finish("deduplication");

  timing?.start("conflict");
  const conflicting = db.prepare(
    `SELECT id FROM records
     WHERE project = ? AND kind = ? AND title = ? AND body <> ?
       AND superseded_by IS NULL AND status <> 'SUPERSEDED'
     ORDER BY updated_at DESC LIMIT 12`,
  ).all(identity.project, classified.kind === "snapshot" ? "fact" : classified.kind, classified.title, classified.claim) as Array<{ id?: unknown }>;
  timing?.finish("conflict");
  const conflictIds = conflicting.map((row) => typeof row.id === "string" ? row.id : "").filter(Boolean);
  const duplicate = existingCandidate !== undefined || typeof existingCanonical?.id === "string";
  const classification: MemoryClassification = duplicate ? "duplicate" : conflictIds.length > 0 ? "conflict" : classified.classification;
  const disposition: CandidateDisposition = duplicate ? "MERGE" : conflictIds.length > 0 ? "REVIEW" : classified.disposition;
  const reason = duplicate ? "duplicate_existing_memory" : conflictIds.length > 0 ? "conflicting_current_memory" : classified.reason;
  const now = normalizedEvent.observedAt ?? new Date().toISOString();

  timing?.start("evidence");
  const evidence = normalizedEvent.evidence ?? null;
  timing?.finish("evidence");

  timing?.start("candidate");
  const candidate: MemoryCandidate = {
    id: existingCandidate?.id ?? candidateId(identity.project, classified.claim), apiVersion: "memory-brain.v1", identity,
    title: classified.title, claim: classified.claim, kind: classified.kind === "snapshot" ? "fact" : classified.kind,
    classification, disposition, status: "UNPROVEN", evidence, createdAt: now,
    ...(existingCandidate === undefined && typeof existingCanonical?.id === "string" ? { duplicateOf: existingCanonical.id } : {}),
    ...(conflictIds.length === 0 ? {} : { conflictWith: conflictIds }),
  };
  const drafts: CandidateDraft[] = [{ claim: candidate.claim, reason: `${candidate.classification}:${reason}`, source_snapshot: null, evidence_ref: evidence?.reference ?? null, status: "UNPROVEN", promoted_record_id: null }];
  timing?.finish("candidate");

  timing?.start("storage");
  const saved = saveCandidates(db, drafts, { project: identity.project, now: new Date(now) });
  const persistedCandidateId = saved.inserted[0]?.id ?? existingCandidate?.id;
  const normalizedCandidate = persistedCandidateId === undefined || persistedCandidateId === candidate.id ? candidate : { ...candidate, id: persistedCandidateId };
  indexCandidate(db, identity.project, normalizedCandidate);
  let canonical: StoredRecord | null = null;
  if (options.persistCanonical === true && candidate.disposition === "KEEP") {
    const result = saveRecord(db, {
      title: candidate.title, body: candidate.claim, kind: candidate.kind, project: identity.project,
      session_id: identity.session, status: "UNPROVEN", evidence: evidence?.text,
      source: "agent", meta: { memory_brain: { api_version: "memory-brain.v1", classification: candidate.classification, source: normalizedEvent.source, revision: normalizedEvent.revision ?? null, evidence_reference: evidence?.reference ?? null } },
    });
    canonical = result.record;
    // Canonical acquisition confirms the candidate by pointer only. The
    // candidate remains UNPROVEN until the existing evidence gate is used.
    promoteCandidates(db, canonical);
  }
  timing?.finish("storage");
  return { candidate: normalizedCandidate, candidateStored: saved.inserted.length > 0, canonical, disposition: candidate.disposition, reason };
}

export function findCandidateCanonical(db: DatabaseSync, identity: MemoryIdentity, candidate: MemoryCandidate): StoredRecord | null {
  const rows = db.prepare("SELECT promoted_record_id FROM knowledge_candidates WHERE project = ? AND claim = ? LIMIT 1").get(identity.project, candidate.claim) as { promoted_record_id?: unknown } | undefined;
  const id = rows?.promoted_record_id;
  return typeof id === "string" ? getRecord(db, id) : null;
}

export class MemoryAcquisition {
  acquire(db: DatabaseSync, identity: MemoryIdentity, event: MemoryEvent, options: MemoryAcquisitionOptions = {}): AcquisitionResult {
    return acquireMemory(db, identity, event, options);
  }
}

export function acquireMemory(db: DatabaseSync, identity: MemoryIdentity, event: MemoryEvent, options: MemoryAcquisitionOptions = {}): AcquisitionResult {
  const span: SpanHandle | undefined = options.observability?.startSpan("memory_brain.acquire", { attributes: { component: "memory-brain", operation: "acquire" } });
  const started = process.hrtime.bigint();
  try {
    const result = acquireMemoryImpl(db, identity, event, options);
    span?.setAttributes({ disposition: result.disposition, candidate_stored: result.candidateStored });
    span?.end("OK");
    options.observability?.recordMetric("bbdb.memory_brain.duration_ms", Number(process.hrtime.bigint() - started) / 1_000_000, "histogram", { operation: "acquire" });
    return result;
  } catch (error) {
    span?.recordError(error, error instanceof Error ? error.name : "MEMORY_BRAIN_ERROR");
    span?.end("ERROR");
    options.observability?.recordMetric("bbdb.memory_brain.errors", 1, "counter", { operation: "acquire" });
    throw error;
  }
}
