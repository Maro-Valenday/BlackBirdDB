import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contentHash, isoTimestamp } from "./text.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";

export const EVENT_TYPES = ["MEMORY_CREATED","MEMORY_UPDATED","EVIDENCE_CHANGED","EVIDENCE_STALE","CONFLICT_DETECTED","CONFLICT_RESOLVED","SYMBOL_CREATED","SYMBOL_CHANGED","SYMBOL_MOVED","SYMBOL_REMOVED","DEPENDENCY_CHANGED","ERROR_OCCURRED","ERROR_RESOLVED","DECISION_MADE","STRATEGY_APPLIED","TASK_STARTED","TASK_COMPLETED","TASK_FAILED","RECOVERY_PERFORMED","CONFIGURATION_CHANGED","PROJECT_STATE_CHANGED"] as const;
export type TemporalEventType = typeof EVENT_TYPES[number];
export const RELATION_TYPES = ["OCCURRED_BEFORE","OCCURRED_AFTER","AFFECTS","CHANGED","CREATED","REMOVED","SUPERSEDES","DERIVED_FROM","RESULTED_IN","RESOLVED_BY","DECIDED_IN","EXPERIENCED_IN","VALID_DURING","RELATED_TO","CAUSES","CAUSED_BY"] as const;
export type TemporalRelationType = typeof RELATION_TYPES[number];
export const EVIDENCE_STATES = ["UNKNOWN","CANDIDATE","SUPPORTED","VERIFIED","CONFLICTING","REJECTED"] as const;
export type EvidenceState = typeof EVIDENCE_STATES[number];
export const TEMPORAL_STATUSES = ["ACTIVE","SUPERSEDED","QUARANTINED"] as const;
export type TemporalStatus = typeof TEMPORAL_STATUSES[number];
export const TIME_BASES = ["VALID","OBSERVED","RECORDED","UNKNOWN"] as const;
export type TimeBasis = typeof TIME_BASES[number];

const MAX_PAYLOAD = 64 * 1024;
const MAX_ROWS = 500;
const MAX_TRAVERSAL_DEPTH = 3;
const ALLOWED = <T extends readonly string[]>(values: T, value: unknown, field: string): T[number] => {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) throw new TypeError(`${field}_INVALID`);
  return value as T[number];
};
const scope = (v: unknown, field: string, max = 512): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new TypeError(`${field}_INVALID`);
  return v.trim();
};
const iso = (v: unknown, field: string, optional = false): string | null => {
  if (v == null && optional) return null;
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw new TypeError(`${field}_INVALID`);
  return new Date(v).toISOString();
};
const json = (v: unknown, field: string): string => {
  const out = JSON.stringify(v ?? null);
  if (out.length > MAX_PAYLOAD) throw new RangeError(`${field}_TOO_LARGE`);
  return out;
};
function ensure(db: DatabaseSync): void {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_temporal_events'").get() as { name?: string } | undefined;
  if (!row) throw new Error("TEMPORAL_SCHEMA_REQUIRED");
}
export function hasTemporalKnowledgeSchema(db: DatabaseSync): boolean {
  return Boolean((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_temporal_events'").get() as { name?: string } | undefined)?.name && (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_temporal_relations'").get() as { name?: string } | undefined)?.name);
}
export function ensureTemporalKnowledgeSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS bb_temporal_events (event_id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL, event_type TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, valid_at TEXT, observed_at TEXT, recorded_at TEXT NOT NULL, time_basis TEXT NOT NULL, source TEXT NOT NULL, evidence_state TEXT NOT NULL, provenance_json TEXT NOT NULL, correlation_id TEXT, causation_id TEXT, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, superseded_by TEXT);
    CREATE TABLE IF NOT EXISTS bb_temporal_relations (relation_id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL, relation_type TEXT NOT NULL, from_entity TEXT NOT NULL, to_entity TEXT NOT NULL, valid_from TEXT, valid_until TEXT, observed_at TEXT, recorded_at TEXT NOT NULL, time_basis TEXT NOT NULL, evidence_state TEXT NOT NULL, provenance_json TEXT NOT NULL, source_event_id TEXT, causation_id TEXT, evidence_ref TEXT, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, superseded_by TEXT);
    CREATE INDEX IF NOT EXISTS bb_temporal_events_scope ON bb_temporal_events(project,root,session,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_events_entity ON bb_temporal_events(project,root,session,entity_id,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_scope ON bb_temporal_relations(project,root,session,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_from ON bb_temporal_relations(project,root,session,from_entity,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_to ON bb_temporal_relations(project,root,session,to_entity,recorded_at);`);
}

export interface TemporalEventInput { project: string; root: string; session: string; eventType: TemporalEventType; entityId: string; payload?: unknown; validAt?: string | null; observedAt?: string | null; recordedAt?: string; timeBasis?: TimeBasis; source?: string; evidenceState?: EvidenceState; provenance?: unknown; correlationId?: string | null; causationId?: string | null; idempotencyKey: string; maxSkewMs?: number; }
export interface TemporalRelationInput { project: string; root: string; session: string; relationType: TemporalRelationType; fromEntity: string; toEntity: string; validFrom?: string | null; validUntil?: string | null; observedAt?: string | null; recordedAt?: string; timeBasis?: TimeBasis; evidenceState?: EvidenceState; provenance?: unknown; sourceEventId?: string; causationId?: string; evidenceRef?: string; }
export interface TemporalCollision { kind: "COLLISION"; idempotencyKey: string; existingEventId: string; expectedHash: string; actualHash: string; quarantined: true; }
export interface TemporalAppendResult { kind: "CREATED" | "DUPLICATE"; event: Record<string, unknown>; };
function tx<T>(db: DatabaseSync, fn: () => T): T { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } }

export function appendTemporalEvent(db: DatabaseSync, input: TemporalEventInput, options: { now?: string; testClock?: boolean } = {}): TemporalAppendResult | TemporalCollision {
  ensure(db); const project = scope(input.project,"project"), root = scope(input.root,"root"), session = scope(input.session,"session");
  const eventType = ALLOWED(EVENT_TYPES,input.eventType,"event_type"), entityId = scope(input.entityId,"entity_id",2048), idempotencyKey = scope(input.idempotencyKey,"idempotency_key",512);
  const payload = json(input.payload,"payload"), hash = contentHash(input.payload ?? null), recorded = iso(options.testClock && options.now ? options.now : isoTimestamp(),"recorded_at")!;
  const valid = iso(input.validAt,"valid_at",true), observed = iso(input.observedAt,"observed_at",true); let basis = input.timeBasis ? ALLOWED(TIME_BASES,input.timeBasis,"time_basis") : (valid ? "VALID" : observed ? "OBSERVED" : "RECORDED") as TimeBasis;
  if (valid && input.maxSkewMs !== undefined && Math.abs(Date.parse(recorded)-Date.parse(valid)) > input.maxSkewMs) basis = "UNKNOWN";
  const evidence = input.evidenceState ? ALLOWED(EVIDENCE_STATES,input.evidenceState,"evidence_state") : "UNKNOWN"; const source = scope(input.source ?? "unknown","source",512); const provenance = json(input.provenance ?? {},"provenance");
  return tx(db, () => { const old = db.prepare("SELECT * FROM bb_temporal_events WHERE idempotency_key=?").get(idempotencyKey) as Record<string, unknown> | undefined;
    if (old) { if (old.payload_hash === hash) return { kind: "DUPLICATE", event: old }; return { kind: "COLLISION", idempotencyKey, existingEventId: String(old.event_id), expectedHash: String(old.payload_hash), actualHash: hash, quarantined: true }; }
    const id = `event:${randomUUID()}`; db.prepare("INSERT INTO bb_temporal_events(event_id,project,root,session,event_type,entity_id,payload_json,payload_hash,valid_at,observed_at,recorded_at,time_basis,source,evidence_state,provenance_json,correlation_id,causation_id,idempotency_key,status,revision,superseded_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id,project,root,session,eventType,entityId,payload,hash,valid,observed,recorded,basis,source,evidence,provenance,input.correlationId ?? null,input.causationId ?? null,idempotencyKey,"ACTIVE",1,null);
    recordDependencyMutationIfAvailable(db,{ project, scope: root, type: "relation", id, operation: "CREATE", payload: { eventType, entityId, hash }, at: recorded });
    return { kind: "CREATED", event: db.prepare("SELECT * FROM bb_temporal_events WHERE event_id=?").get(id) as Record<string, unknown> }; });
}

export interface TemporalRelationResult { relation: Record<string, unknown>; supersededId?: string; }
export function appendTemporalRelation(db: DatabaseSync, input: TemporalRelationInput, options: { now?: string; testClock?: boolean } = {}): TemporalRelationResult {
  ensure(db); const project=scope(input.project,"project"),root=scope(input.root,"root"),session=scope(input.session,"session"); const relationType=ALLOWED(RELATION_TYPES,input.relationType,"relation_type"); const from=scope(input.fromEntity,"from_entity",2048),to=scope(input.toEntity,"to_entity",2048); if (from===to && relationType!=="OCCURRED_BEFORE" && relationType!=="OCCURRED_AFTER") throw new TypeError("SELF_RELATION_INVALID");
  const vf=iso(input.validFrom,"valid_from",true), vu=iso(input.validUntil,"valid_until",true); if(vf&&vu&&Date.parse(vf)>Date.parse(vu)) throw new RangeError("VALID_INTERVAL_INVALID"); const evidence=input.evidenceState?ALLOWED(EVIDENCE_STATES,input.evidenceState,"evidence_state"):"UNKNOWN"; const causal=["CAUSES","CAUSED_BY","RESULTED_IN","RESOLVED_BY"].includes(relationType); if(causal && (!input.sourceEventId || !input.causationId || !input.evidenceRef || evidence === "UNKNOWN" || evidence === "CANDIDATE")) throw new Error("CAUSAL_EVIDENCE_REQUIRED"); if(input.sourceEventId){const e=db.prepare("SELECT project,root,session FROM bb_temporal_events WHERE event_id=?").get(input.sourceEventId) as Record<string,unknown>|undefined;if(!e||e.project!==project||e.root!==root||e.session!==session)throw new Error("SOURCE_EVENT_SCOPE_INVALID");} if(input.causationId){const c=db.prepare("SELECT project,root,session FROM bb_temporal_events WHERE event_id=?").get(input.causationId) as Record<string,unknown>|undefined;if(!c||c.project!==project||c.root!==root||c.session!==session)throw new Error("CAUSATION_SCOPE_INVALID");} if(causal && from===to) throw new Error("CAUSAL_SELF_EDGE");
  const recorded=iso(options.testClock && options.now ? options.now : isoTimestamp(),"recorded_at")!, observed=iso(input.observedAt,"observed_at",true), basis=input.timeBasis?ALLOWED(TIME_BASES,input.timeBasis,"time_basis"):(vf?"VALID":observed?"OBSERVED":"UNKNOWN") as TimeBasis, provenance=json(input.provenance??{},"provenance");
  const fingerprint=contentHash({project,root,session,relationType,from,to,vf,vu,evidence,provenance,input: { sourceEventId: input.sourceEventId ?? null, causationId: input.causationId ?? null, evidenceRef: input.evidenceRef ?? null }});
  return tx(db,()=>{const duplicate=db.prepare("SELECT * FROM bb_temporal_relations WHERE idempotency_key=?").get(fingerprint) as Record<string,unknown>|undefined; if(duplicate) return {relation:duplicate}; if(causal){const cyc=db.prepare("WITH RECURSIVE reach(x) AS (SELECT to_entity FROM bb_temporal_relations WHERE project=? AND root=? AND session=? AND relation_type IN ('CAUSES','RESULTED_IN') AND status='ACTIVE' AND from_entity=? UNION SELECT t.to_entity FROM bb_temporal_relations t JOIN reach r ON t.from_entity=r.x WHERE t.project=? AND t.root=? AND t.session=? AND t.relation_type IN ('CAUSES','RESULTED_IN') AND t.status='ACTIVE') SELECT 1 FROM reach WHERE x=? LIMIT 1").get(project,root,session,to,project,root,session,from); if(cyc) throw new Error("CAUSAL_CYCLE");} const active=db.prepare("SELECT * FROM bb_temporal_relations WHERE project=? AND root=? AND session=? AND relation_type=? AND from_entity=? AND to_entity=? AND status='ACTIVE' ORDER BY revision DESC LIMIT 1").get(project,root,session,relationType,from,to) as Record<string,unknown>|undefined; const id=`relation:${randomUUID()}`; const rev=(active ? Number(active.revision) : 0)+1;
    if(active) {
      db.prepare("UPDATE bb_temporal_relations SET status='SUPERSEDED',superseded_by=? WHERE relation_id=?").run(id,active.relation_id);
      recordDependencyMutationIfAvailable(db, { project, scope: root, type: "relation", id: String(active.relation_id), operation: "UPDATE", payload: { relationType, from, to, supersededBy: id }, at: recorded });
    }
     db.prepare("INSERT INTO bb_temporal_relations(relation_id,project,root,session,relation_type,from_entity,to_entity,valid_from,valid_until,observed_at,recorded_at,time_basis,evidence_state,provenance_json,source_event_id,causation_id,evidence_ref,idempotency_key,status,revision,superseded_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id,project,root,session,relationType,from,to,vf,vu,observed,recorded,basis,evidence,provenance,input.sourceEventId??null,input.causationId??null,input.evidenceRef??null,fingerprint,"ACTIVE",rev,null); recordDependencyMutationIfAvailable(db,{project,scope:root,type:"relation",id,operation:"CREATE",payload:{relationType,from,to},at:recorded}); return {relation:db.prepare("SELECT * FROM bb_temporal_relations WHERE relation_id=?").get(id) as Record<string,unknown>,supersededId:active?.relation_id}; });
}

export function getTemporalEvent(db: DatabaseSync, eventId: string): Record<string, unknown> | null { ensure(db); return (db.prepare("SELECT * FROM bb_temporal_events WHERE event_id=?").get(scope(eventId,"event_id",2048)) as Record<string,unknown>|undefined)??null; }
export interface TemporalQuery { project:string;root:string;session:string;entityId?:string;relationType?:TemporalRelationType;asOf?:string;observedAsOf?:string;includeHistory?:boolean;maxRows?:number;maxDepth?:number; }
export interface TemporalTraversalMetadata { max_depth:number;traversed_depth:number;relations_truncated:boolean;events_truncated:boolean; }
export interface TemporalQueryResult { events:Record<string,unknown>[];relations:Record<string,unknown>[];traversal:TemporalTraversalMetadata; }

export function queryTemporalKnowledge(db: DatabaseSync, q: TemporalQuery): TemporalQueryResult {
  ensure(db);
  const p = scope(q.project, "project");
  const r = scope(q.root, "root");
  const s = scope(q.session, "session");
  const maxDepth = q.maxDepth ?? 1;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > MAX_TRAVERSAL_DEPTH) throw new RangeError("MAX_DEPTH_INVALID");
  if (q.maxRows !== undefined && (!Number.isInteger(q.maxRows) || q.maxRows < 1)) throw new RangeError("MAX_ROWS_INVALID");
  const limit = Math.min(MAX_ROWS, q.maxRows ?? 100);
  const seed = q.entityId === undefined ? null : scope(q.entityId, "entity_id", 2048);
  if (maxDepth > 1 && seed === null) throw new Error("TRAVERSAL_SEED_REQUIRED");
  const relationType = q.relationType === undefined ? undefined : ALLOWED(RELATION_TYPES, q.relationType, "relation_type");
  const cutoff = q.asOf === undefined ? null : iso(q.asOf, "as_of");
  const observedCutoff = q.observedAsOf === undefined ? null : iso(q.observedAsOf, "observed_as_of");

  const relationPredicates = ["project=?", "root=?", "session=?"];
  const relationParams: Array<string | number> = [p, r, s];
  const eventPredicates = ["project=?", "root=?", "session=?"];
  const eventParams: Array<string | number> = [p, r, s];
  if (!q.includeHistory) {
    relationPredicates.push("status='ACTIVE'");
    eventPredicates.push("status='ACTIVE'");
  }
  if (relationType !== undefined) {
    relationPredicates.push("relation_type=?");
    relationParams.push(relationType);
  }
  if (cutoff !== null) {
    relationPredicates.push("(valid_from IS NULL OR valid_from<=?) AND (valid_until IS NULL OR valid_until>=?)");
    relationParams.push(cutoff, cutoff);
    eventPredicates.push("(valid_at IS NULL OR valid_at<=?)");
    eventParams.push(cutoff);
  }
  if (observedCutoff !== null) {
    relationPredicates.push("(observed_at IS NULL OR observed_at<=?)");
    relationParams.push(observedCutoff);
    eventPredicates.push("(observed_at IS NULL OR observed_at<=?)");
    eventParams.push(observedCutoff);
  }
  const relationWhere = relationPredicates.join(" AND ");
  const eventWhere = eventPredicates.join(" AND ");
  const relationById = new Map<string, Record<string, unknown>>();
  const entityDepth = new Map<string, number>();
  const excludedRelationIds = new Set<string>();
  if (seed !== null) entityDepth.set(seed, 0);
  let relationsTruncated = false;
  let traversedDepth = 0;

  const fetchIncidentRelations = (frontier: string[], column: "from_entity" | "to_entity", take: number): Record<string, unknown>[] => {
    if (frontier.length === 0) return [];
    const entitySlots = frontier.map(() => "?").join(",");
    const excluded = [...excludedRelationIds];
    const excludedSql = excluded.length === 0 ? "" : ` AND relation_id NOT IN (${excluded.map(() => "?").join(",")})`;
    const sql = `SELECT * FROM bb_temporal_relations WHERE ${relationWhere} AND ${column} IN (${entitySlots})${excludedSql} ORDER BY recorded_at,relation_id LIMIT ?`;
    return db.prepare(sql).all(...relationParams, ...frontier, ...excluded, take) as Record<string, unknown>[];
  };

  if (seed === null) {
    const rows = db.prepare(`SELECT * FROM bb_temporal_relations WHERE ${relationWhere} ORDER BY recorded_at,relation_id LIMIT ?`)
      .all(...relationParams, limit + 1) as Record<string, unknown>[];
    relationsTruncated = rows.length > limit;
    for (const row of rows.slice(0, limit)) relationById.set(String(row.relation_id), row);
  } else {
    let frontier = [seed];
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
      const remaining = limit - relationById.size;
      if (remaining === 0) {
        const hasMoreOutgoing = fetchIncidentRelations(frontier, "from_entity", 1).length > 0;
        const hasMoreIncoming = fetchIncidentRelations(frontier, "to_entity", 1).length > 0;
        relationsTruncated = relationsTruncated || hasMoreOutgoing || hasMoreIncoming;
        break;
      }
      const candidates = new Map<string, Record<string, unknown>>();
      for (const row of fetchIncidentRelations(frontier, "from_entity", remaining + 1)) candidates.set(String(row.relation_id), row);
      for (const row of fetchIncidentRelations(frontier, "to_entity", remaining + 1)) candidates.set(String(row.relation_id), row);
      const ordered = [...candidates.values()].sort((left, right) =>
        String(left.recorded_at).localeCompare(String(right.recorded_at)) || String(left.relation_id).localeCompare(String(right.relation_id)));
      if (ordered.length > remaining) relationsTruncated = true;
      const frontierSet = new Set(frontier);
      const next = new Set<string>();
      for (const row of ordered.slice(0, remaining)) {
        const relationId = String(row.relation_id);
        if (relationById.has(relationId)) continue;
        relationById.set(relationId, { ...row, graph_distance: depth });
        excludedRelationIds.add(relationId);
        traversedDepth = depth;
        const from = String(row.from_entity);
        const to = String(row.to_entity);
        const neighbor = frontierSet.has(from) ? to : from;
        if (!entityDepth.has(neighbor)) {
          entityDepth.set(neighbor, depth);
          next.add(neighbor);
        }
      }
      frontier = [...next];
    }
  }

  const eventEntities = [...entityDepth.keys()];
  const eventEntitySql = seed === null ? "" : ` AND entity_id IN (${eventEntities.map(() => "?").join(",")})`;
  const eventRows = db.prepare(`SELECT * FROM bb_temporal_events WHERE ${eventWhere}${eventEntitySql} ORDER BY recorded_at,event_id LIMIT ?`)
    .all(...eventParams, ...(seed === null ? [] : eventEntities), limit + 1) as Record<string, unknown>[];
  const eventsTruncated = eventRows.length > limit;
  const events = eventRows.slice(0, limit).map((row) => seed === null
    ? row
    : { ...row, graph_distance: entityDepth.get(String(row.entity_id)) ?? 0 });

  return {
    events,
    relations: [...relationById.values()],
    traversal: { max_depth: maxDepth, traversed_depth: traversedDepth, relations_truncated: relationsTruncated, events_truncated: eventsTruncated },
  };
}
export function temporalStats(db: DatabaseSync, project:string, root:string, session:string): {events:number;relations:number;activeEvents:number;activeRelations:number} { ensure(db); const p=scope(project,"project"),r=scope(root,"root"),s=scope(session,"session"); const one=(sql:string)=>Number((db.prepare(sql).get(p,r,s) as {n:number}).n); return {events:one("SELECT count(*) n FROM bb_temporal_events WHERE project=? AND root=? AND session=?"),relations:one("SELECT count(*) n FROM bb_temporal_relations WHERE project=? AND root=? AND session=?"),activeEvents:one("SELECT count(*) n FROM bb_temporal_events WHERE project=? AND root=? AND session=? AND status='ACTIVE'"),activeRelations:one("SELECT count(*) n FROM bb_temporal_relations WHERE project=? AND root=? AND session=? AND status='ACTIVE'")}; }
