import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import {
  appendTemporalEvent,
  appendTemporalRelation,
  getTemporalEvent,
  type EvidenceState,
  type TemporalEventType,
} from "./temporal-knowledge.ts";
import { getRecord } from "./records.ts";

const text = (v: unknown, field: string, max = 512): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new TypeError(`${field}_INVALID`);
  return v.trim();
};
const list = (v: unknown, field: string, max = 128): unknown[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw new TypeError(`${field}_INVALID`);
  return v;
};
const evidence = (v: unknown, fallback: EvidenceState = "UNKNOWN"): EvidenceState => {
  if (v === undefined) return fallback;
  if (!["UNKNOWN", "CANDIDATE", "SUPPORTED", "VERIFIED", "CONFLICTING", "REJECTED"].includes(String(v))) throw new TypeError("evidence_state_INVALID");
  return v as EvidenceState;
};
function provenance(value: unknown, source: string): Record<string, unknown> {
  if (value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value))) throw new TypeError("provenance_INVALID");
  return { source, ...(value as Record<string, unknown> | undefined ?? {}) };
}
function relationIfNew(db: DatabaseSync, input: Parameters<typeof appendTemporalRelation>[1], marker: string): void {
  const rows = db.prepare("SELECT provenance_json FROM bb_temporal_relations WHERE project=? AND root=? AND session=? AND relation_type=? AND from_entity=? AND to_entity=? AND status='ACTIVE'").all(input.project, input.root, input.session, input.relationType, input.fromEntity, input.toEntity) as Array<{ provenance_json?: unknown }>;
  if (rows.some((r) => typeof r.provenance_json === "string" && r.provenance_json.includes(marker))) return;
  appendTemporalRelation(db, input);
}

export interface CodebaseMapRefreshInput {
  project: string; root: string; session: string; revision: string;
  stats: Record<string, unknown>; changedSymbols: Array<Record<string, unknown>>;
  changedRelations?: Array<Record<string, unknown>>; changedRelationsTruncated?: boolean;
  observedAt?: string | null; provenance?: unknown;
}
export function projectCodebaseMapRefresh(db: DatabaseSync, input: CodebaseMapRefreshInput): { events: unknown[]; relations: unknown[] } {
  const project = text(input.project, "project"), root = text(input.root, "root"), session = text(input.session, "session"), revision = text(input.revision, "revision");
  if (!input.stats || typeof input.stats !== "object" || Array.isArray(input.stats)) throw new TypeError("stats_REQUIRED");
  const symbols = list(input.changedSymbols, "changedSymbols").filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
  if (symbols.length !== input.changedSymbols.length) throw new TypeError("changedSymbols_INVALID");
  const freshness = String((input.stats.freshness_check as Record<string, unknown> | undefined)?.freshness ?? input.stats.freshness ?? "unknown");
  const partial = freshness !== "current_at_check" || Number((input.stats.freshness_check as Record<string, unknown> | undefined)?.changed_or_unindexed_files ?? 0) > 0 || input.stats.partial === true;
  const state: EvidenceState = partial ? "UNKNOWN" : "CANDIDATE";
  const base = `codegraph:${revision}`; const prov = provenance(input.provenance, "codebase-map");
  const events: unknown[] = []; const relations: unknown[] = [];
  const stateResult = appendTemporalEvent(db, { project, root, session, eventType: "PROJECT_STATE_CHANGED", entityId: `project:${project}`, payload: { revision, stats: input.stats, partial }, observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN", source: "codebase-map", evidenceState: state, provenance: prov, idempotencyKey: `${base}:state` }); events.push(stateResult);
  for (const symbol of symbols) {
    const id = text(symbol.id ?? symbol.symbolId ?? symbol.name, "symbol.id", 2048); const kind = String(symbol.change ?? symbol.type ?? "changed").toLowerCase();
    const eventType: TemporalEventType = kind.includes("create") ? "SYMBOL_CREATED" : kind.includes("remov") || kind.includes("delet") ? "SYMBOL_REMOVED" : kind.includes("mov") ? "SYMBOL_MOVED" : "SYMBOL_CHANGED";
    events.push(appendTemporalEvent(db, { project, root, session, eventType, entityId: `symbol:${id}`, payload: { ...symbol, revision }, observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN", source: "codebase-map", evidenceState: state, provenance: prov, idempotencyKey: `${base}:symbol:${id}` }));
  }
  for (const rel of list(input.changedRelations, "changedRelations")) {
    if (!rel || typeof rel !== "object" || Array.isArray(rel)) throw new TypeError("changedRelations_INVALID");
    const from = text((rel as Record<string, unknown>).from ?? (rel as Record<string, unknown>).fromEntity, "relation.from", 2048), to = text((rel as Record<string, unknown>).to ?? (rel as Record<string, unknown>).toEntity, "relation.to", 2048);
    const descriptor = rel as Record<string, unknown>;
    const graphRelationType = text(descriptor.relationType ?? descriptor.type ?? "related", "relation.type", 128);
    const change = String(descriptor.change ?? "changed").toLowerCase();
    if (!["added", "removed", "changed"].includes(change)) throw new TypeError("relation.change_INVALID");
    const edgeId = text(descriptor.id ?? descriptor.edgeId ?? createHash("sha256").update(`${from}\n${to}\n${graphRelationType}\n${change}`).digest("hex"), "relation.id", 2048);
    const marker = `${base}:edge:${edgeId}:${change}`;
    const edgeResult = appendTemporalEvent(db, {
      project, root, session, eventType: "DEPENDENCY_CHANGED", entityId: `codegraph:edge:${edgeId}`,
      payload: {
        edgeId, from, to, relationType: graphRelationType, change,
        evidence: descriptor.evidence ?? null,
        confidence: descriptor.confidence ?? null,
        previousConfidence: descriptor.previousConfidence ?? null,
        revision,
      },
      observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN",
      source: "codebase-map", evidenceState: state, provenance: { ...prov, projector_key: marker },
      idempotencyKey: marker,
    });
    events.push(edgeResult);
    const eventId = typeof (edgeResult as any).event?.event_id === "string" ? String((edgeResult as any).event.event_id) : undefined;
    if (eventId !== undefined) {
      for (const [endpoint, entity] of [["from", from], ["to", to]] as const) {
        const relationKey = `${marker}:${endpoint}`;
        relationIfNew(db, {
          project, root, session, relationType: "AFFECTS", fromEntity: eventId,
          toEntity: `codegraph:${entity}`, observedAt: input.observedAt,
          timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN", evidenceState: "CANDIDATE",
          provenance: { ...prov, projector_key: relationKey, graph_edge_id: edgeId, endpoint },
          sourceEventId: eventId,
        }, relationKey);
        relations.push(relationKey);
      }
    }
  }
  if (input.changedRelationsTruncated === true) {
    events.push(appendTemporalEvent(db, {
      project, root, session, eventType: "PROJECT_STATE_CHANGED", entityId: `project:${project}`,
      payload: { revision, relation_delta_truncated: true, relation_delta_limit: 512 },
      observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN",
      source: "codebase-map", evidenceState: "UNKNOWN", provenance: prov,
      idempotencyKey: `${base}:edge-delta-truncated`,
    }));
  }
  return { events, relations };
}

export interface MemoryRecordEventInput { project: string; root: string; session: string; recordId: string; eventType: Extract<TemporalEventType, "MEMORY_CREATED" | "MEMORY_UPDATED" | "EVIDENCE_CHANGED" | "EVIDENCE_STALE">; observedAt?: string | null; validAt?: string | null; provenance?: unknown; evidenceRefs?: string[]; supersedesRecordId?: string | null; }
export function projectMemoryRecordEvent(db: DatabaseSync, input: MemoryRecordEventInput): unknown {
  const project = text(input.project, "project"), recordId = text(input.recordId, "recordId", 2048); const record = getRecord(db, recordId);
  if (!record || record.project !== project) throw new Error("RECORD_SCOPE_INVALID");
  const root = text(input.root, "root");
  // Shared records have no owner session. Store their temporal history in an
  // explicit project-shared lane so every authorized session in this project
  // can retrieve it without widening queries across session-scoped records.
  const session = record.session_id === null ? "session:project-shared" : text(record.session_id, "record.session_id");
  const event = appendTemporalEvent(db, { project, root, session, eventType: input.eventType, entityId: `record:${recordId}`, payload: { recordId, evidenceRefs: list(input.evidenceRefs, "evidenceRefs"), supersedesRecordId: input.supersedesRecordId ?? null }, validAt: input.validAt, observedAt: input.observedAt, timeBasis: input.validAt ? "VALID" : input.observedAt ? "OBSERVED" : "UNKNOWN", source: "memory-record", evidenceState: "SUPPORTED", provenance: provenance(input.provenance, "memory-record"), idempotencyKey: `memory-record:${recordId}:${input.eventType}:${input.validAt ?? input.observedAt ?? "unknown"}` });
  if (input.supersedesRecordId) {
    const supersededId = text(input.supersedesRecordId, "supersedesRecordId", 2048);
    const superseded = getRecord(db, supersededId);
    if (!superseded || superseded.project !== project) throw new Error("SUPERSEDES_SCOPE_INVALID");
    const eventRow = "event" in event && event.event && typeof event.event === "object" ? event.event as Record<string, unknown> : {};
    const eventId = typeof eventRow.event_id === "string" ? eventRow.event_id : undefined;
    const observedAt = typeof eventRow.observed_at === "string" ? eventRow.observed_at : input.observedAt;
    if (eventId) appendTemporalRelation(db, {
      project, root, session, relationType: "SUPERSEDES", fromEntity: `record:${recordId}`, toEntity: `record:${supersededId}`,
      observedAt, timeBasis: observedAt ? "OBSERVED" : "UNKNOWN", evidenceState: "SUPPORTED", sourceEventId: eventId,
      provenance: { ...provenance(input.provenance, "memory-record"), relation_source: "stored_supersedes" },
    });
  }
  return event;
}

export interface ErrorMemoryObservedInput {
  project: string; root: string; session: string; recordId: string;
  errorCode?: string | null; state?: string | null;
  codeRefs?: Array<{ path: string; symbol?: string | null; verified_by?: string | null }>;
  observedAt?: string | null; provenance?: unknown;
}

/**
 * Records an Error Memory observation without treating the caller's report as
 * proof that the error was reproduced or caused by the referenced symbol.
 */
export function projectErrorMemoryObserved(db: DatabaseSync, input: ErrorMemoryObservedInput): { event: unknown; relations: unknown[] } {
  const project = text(input.project, "project"), root = text(input.root, "root"), session = text(input.session, "session");
  const recordId = text(input.recordId, "recordId", 2048);
  const record = getRecord(db, recordId);
  if (!record || record.project !== project) throw new Error("RECORD_SCOPE_INVALID");
  const refs = list(input.codeRefs, "codeRefs", 32).map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`codeRefs[${index}]_INVALID`);
    const ref = value as Record<string, unknown>;
    return {
      path: text(ref.path, `codeRefs[${index}].path`, 300),
      symbol: ref.symbol === null || ref.symbol === undefined ? null : text(ref.symbol, `codeRefs[${index}].symbol`, 200),
      verified_by: ref.verified_by === null || ref.verified_by === undefined ? null : text(ref.verified_by, `codeRefs[${index}].verified_by`, 128),
    };
  });
  const result = appendTemporalEvent(db, {
    project, root, session, eventType: "ERROR_OCCURRED", entityId: `record:${recordId}`,
    payload: { recordId, errorCode: input.errorCode ?? null, state: input.state ?? null, codeRefs: refs },
    // Error Memory receives a caller report. Its actual event time is unknown;
    // observedAt records when BBDB accepted the report.
    observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN",
    source: "error-memory", evidenceState: "CANDIDATE", provenance: provenance(input.provenance, "error-memory"),
    idempotencyKey: `error-memory:${recordId}:ERROR_OCCURRED`,
  });
  if ("kind" in result && result.kind === "COLLISION") return { event: result, relations: [] };
  const row = result.event;
  const eventId = typeof row.event_id === "string" ? row.event_id : undefined;
  if (eventId === undefined) return { event: result, relations: [] };
  const eventObservedAt = typeof row.observed_at === "string" ? row.observed_at : input.observedAt;
  const relations = refs.map((ref) => appendTemporalRelation(db, {
    project, root, session, relationType: "RELATED_TO", fromEntity: `record:${recordId}`,
    toEntity: `code-reference:${ref.path}#${ref.symbol ?? ""}`,
    observedAt: eventObservedAt, timeBasis: eventObservedAt ? "OBSERVED" : "UNKNOWN",
    evidenceState: "CANDIDATE", sourceEventId: eventId,
    provenance: { ...provenance(input.provenance, "error-memory"), verified_by: ref.verified_by, causal: false },
  }));
  return { event: result, relations };
}

export interface ExperienceObservationInput { project: string; root: string; session: string; eventId: string; outcomeId?: string; observedAt?: string | null; evidenceState?: EvidenceState; outcome?: string; evidenceRefs?: string[]; attribution?: Record<string, unknown>; provenance?: unknown; }
export function projectExperienceObservation(db: DatabaseSync, input: ExperienceObservationInput): { event: unknown; relation?: unknown } {
  const project = text(input.project, "project"), eventId = text(input.eventId, "eventId", 2048); const outcome = String(input.outcome ?? "").toUpperCase();
  const weak = ["UNKNOWN", "MIXED", "UNVERIFIED", "NOT_MEASURED", "CLAIMED", "INCONCLUSIVE", "BLOCKED"].includes(outcome) || !input.outcome;
  const state = weak ? "CANDIDATE" : evidence(input.evidenceState, "CANDIDATE"); const refs = list(input.evidenceRefs, "evidenceRefs");
  const ev = appendTemporalEvent(db, { project, root: text(input.root, "root"), session: text(input.session, "session"), eventType: "EVIDENCE_CHANGED", entityId: `experience:event:${eventId}`, payload: { eventId, outcomeId: input.outcomeId ?? null, outcome, attribution: input.attribution ?? null, evidenceRefs: refs }, observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN", source: "experience-brain", evidenceState: state, provenance: provenance(input.provenance, "experience-brain"), idempotencyKey: `experience:${eventId}:${input.outcomeId ?? "none"}` });
  if (input.outcomeId && !weak && ["SUPPORTED", "VERIFIED"].includes(state)) {
    const eventKey = typeof (ev as any).event?.event_id === "string" ? String((ev as any).event.event_id) : undefined;
    const relation = appendTemporalRelation(db, { project, root: text(input.root, "root"), session: text(input.session, "session"), relationType: "RESULTED_IN", fromEntity: `experience:event:${eventId}`, toEntity: `experience:outcome:${text(input.outcomeId, "outcomeId", 2048)}`, observedAt: input.observedAt, timeBasis: input.observedAt ? "OBSERVED" : "UNKNOWN", evidenceState: state, evidenceRef: refs[0] as string, causationId: eventKey, sourceEventId: eventKey, provenance: { ...provenance(input.provenance, "experience-brain"), independent: true } });
    return { event: ev, relation };
  }
  return { event: ev };
}
