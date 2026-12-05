import type { DatabaseSync } from "node:sqlite";
import { consolidateMemory } from "./consolidation.ts";
import { buildContextBridge } from "../core/context-bridge.ts";
import { getRecord, type StoredRecord } from "../core/records.ts";
import { retrieve } from "../core/retrieval.ts";
import { hasTemporalKnowledgeSchema, queryTemporalKnowledge } from "../core/temporal-knowledge.ts";
import type { MemoryDeliveryDecision, MemoryDeliveryResult, MemoryIdentity, MemoryLayer } from "./contracts.ts";

function bounded(value: string, max: number): string { return Array.from(value).slice(0, max).join(""); }

function temporalHistoryBlock(db: DatabaseSync, decision: MemoryDeliveryDecision, records: readonly StoredRecord[]): string {
  try {
    if (!hasTemporalKnowledgeSchema(db)) return "";
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const record of records.slice(0, decision.maxRecords)) {
      // Global records are not expanded into the requesting project's history.
      // Private records use their owner session. Project-shared records use
      // the explicit shared lane written by the Memory projector.
      if (record.project !== decision.identity.project) continue;
      const session = record.session_id ?? "session:project-shared";
      const result = queryTemporalKnowledge(db, {
        project: decision.identity.project,
        root: decision.identity.root,
        session,
        entityId: `record:${record.id}`,
        includeHistory: true,
        maxRows: 4,
      });
      for (const event of result.events) {
        const id = String(event.event_id ?? "");
        if (!id || seen.has(`event:${id}`)) continue;
        seen.add(`event:${id}`);
        const valid = typeof event.valid_at === "string" ? event.valid_at : "unknown";
        const observed = typeof event.observed_at === "string" ? event.observed_at : "unknown";
        const recorded = typeof event.recorded_at === "string" ? event.recorded_at : "unknown";
        lines.push(`- event ${String(event.event_type ?? "UNKNOWN")}; valid_at=${valid}; observed_at=${observed}; recorded_at=${recorded}; evidence=${String(event.evidence_state ?? "UNKNOWN")}; source=${String(event.source ?? "unknown")}`);
      }
      for (const relation of result.relations) {
        const id = String(relation.relation_id ?? "");
        if (!id || seen.has(`relation:${id}`)) continue;
        seen.add(`relation:${id}`);
        const from = bounded(String(relation.from_entity ?? ""), 300);
        const to = bounded(String(relation.to_entity ?? ""), 500);
        const fromTime = typeof relation.valid_from === "string" ? relation.valid_from : "open";
        const untilTime = typeof relation.valid_until === "string" ? relation.valid_until : "open";
        const observed = typeof relation.observed_at === "string" ? relation.observed_at : "unknown";
        lines.push(`- relation ${String(relation.relation_type ?? "RELATED_TO")} ${from} -> ${to}; valid=[${fromTime},${untilTime}]; observed_at=${observed}; evidence=${String(relation.evidence_state ?? "UNKNOWN")}`);
      }
    }
    if (lines.length === 0) return "";
    return ["Temporal history (bounded reference data; absent valid_at means event time is unknown):", ...lines.slice(0, 24)].join("\n");
  } catch {
    // Temporal history is an optional projection and must not break memory
    // retrieval if its schema or rows are unavailable.
    return "";
  }
}

function appendTemporalWithinBudget(context: string, temporal: string, maxChars: number): { context: string; included: boolean; truncated: boolean } {
  if (temporal === "") return { context, included: false, truncated: false };
  const remaining = maxChars - context.length;
  if (remaining <= 2) return { context, included: false, truncated: true };
  const lines = temporal.split("\n");
  let output = lines[0]!;
  let truncated = false;
  for (const line of lines.slice(1)) {
    const next = `${output}\n${line}`;
    if (Array.from(next).length > remaining) { truncated = true; break; }
    output = next;
  }
  if (lines.length > 1 && output === lines[0]!) return { context, included: false, truncated: true };
  return { context: `${context}${context === "" ? "" : "\n\n"}${output}`, included: true, truncated };
}

export function planMemoryDelivery(identity: MemoryIdentity, query: string, options: { layer?: MemoryLayer; maxRecords?: number; maxChars?: number; includeGlobal?: boolean } = {}): MemoryDeliveryDecision {
  if (identity.project.trim() === "" || identity.root.trim() === "" || identity.session.trim() === "") throw new TypeError("MEMORY_IDENTITY_INVALID");
  const maxChars = Math.max(512, Math.min(16_000, options.maxChars ?? 6_000));
  const maxRecords = Math.max(1, Math.min(12, options.maxRecords ?? 8));
  const firstLayer = options.layer ?? "stable";
  const layers = [...new Set<MemoryLayer>([firstLayer, "dynamic", "relevant"])] as MemoryLayer[];
  return { apiVersion: "memory-brain.v1", identity, layers, query: query.trim().slice(0, 1200), scope: options.includeGlobal === true ? "both" : "project", maxRecords, maxChars, shouldRetrieve: query.trim() !== "", reason: query.trim() === "" ? "empty_focus" : "bounded_memory_brain_recall" };
}

export function deliverMemory(db: DatabaseSync | null | undefined, decision: MemoryDeliveryDecision): MemoryDeliveryResult {
  if (db === null || db === undefined || !decision.shouldRetrieve) return { decision, context: "", records: [], includedIds: [], diagnostics: [db === null || db === undefined ? "database_unavailable" : "retrieval_skipped"] };
  try {
    // ContextBridge remains the single renderer and provenance/status guard.
    // Its historical scope resolver includes global rows for a project, so the
    // injected retrieval function narrows the default lane to the authenticated
    // project while retaining explicit trusted global recall.
    const maxTokens = Math.max(256, Math.min(1_200, Math.ceil(decision.maxChars / 3)));
    const bridge = buildContextBridge(db, {
      project: decision.identity.project,
      query: decision.query,
      maxRecords: decision.maxRecords,
      maxTokens,
      timeoutMs: 1_000,
      retrieveFn: (source, params) => {
        const result = retrieve(source, {
          ...params,
          project: decision.identity.project,
          scope: decision.scope === "both" ? "both" : "project",
        });
        // Retrieval itself is project-scoped, but session-owned records are
        // private. Filter them before ContextBridge renders any record body.
        return {
          ...result,
          hits: result.hits.filter((hit) => {
            const record = getRecord(source, hit.id);
            return record !== null && (record.session_id === null || record.session_id === decision.identity.session);
          }),
        };
      },
    });
    const records: StoredRecord[] = [];
    for (const id of bridge.source_record_ids) {
      const record = getRecord(db, id);
      if (record === null || record.superseded_by !== null || record.status === "SUPERSEDED") continue;
      if (record.project !== decision.identity.project && !(decision.scope === "both" && record.project === "OpenCode-Global")) continue;
      if (record.session_id !== null && record.session_id !== decision.identity.session) continue;
      records.push(record);
    }
    const diagnostics = [
      ...(bridge.status === "empty" ? [`context_bridge:${bridge.reason}`] : []),
      ...(bridge.truncated ? ["context_bridge:truncated"] : []),
      ...(bridge.query_truncated ? ["context_bridge:query_truncated"] : []),
      ...bridge.conflicts.map((conflict) => `conflict:${conflict.a}:${conflict.b}:${conflict.reason}`),
    ];
    const context = bridge.context === null ? "" : bounded(bridge.context, decision.maxChars);
    const temporal = appendTemporalWithinBudget(context, temporalHistoryBlock(db, decision, records), decision.maxChars);
    if (temporal.included) diagnostics.push("temporal_history:included");
    if (temporal.truncated) diagnostics.push("temporal_history:budget_limited");
    return { decision, context: temporal.context, records, includedIds: records.map((record) => record.id), diagnostics };
  } catch { return { decision, context: "", records: [], includedIds: [], diagnostics: ["retrieval_unavailable"] }; }
}

export class MemoryDeliveryPlanner {
  plan(identity: MemoryIdentity, query: string, options: Parameters<typeof planMemoryDelivery>[2] = {}): MemoryDeliveryDecision { return planMemoryDelivery(identity, query, options); }
}

export class MemoryDeliveryAdapter {
  deliver(db: DatabaseSync | null | undefined, decision: MemoryDeliveryDecision): MemoryDeliveryResult { return deliverMemory(db, decision); }
}

export class MemoryOrganizer {
  organize(report: import("./contracts.ts").ConsolidationReport): import("./contracts.ts").ConsolidationReport { return report; }
}

export class MemoryMaintenance {
  maintain(db: DatabaseSync, identity: MemoryIdentity, limit = 200): import("./contracts.ts").ConsolidationReport { return consolidateMemory(db, identity, limit); }
}
