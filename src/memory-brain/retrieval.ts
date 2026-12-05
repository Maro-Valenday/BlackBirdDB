import type { DatabaseSync } from "node:sqlite";
import { retrieve } from "../core/retrieval.ts";
import { GLOBAL_PROJECT, getRecord, type StoredRecord } from "../core/records.ts";
import type { MemoryRetrievalRequest } from "./contracts.ts";

export interface MemoryRetrievalResult { records: readonly StoredRecord[]; diagnostics: readonly string[]; }

export function retrieveMemory(db: DatabaseSync, request: MemoryRetrievalRequest): MemoryRetrievalResult {
  if (request.identity.project.trim() === "" || request.identity.root.trim() === "" || request.identity.session.trim() === "") throw new TypeError("MEMORY_IDENTITY_INVALID");
  const result = retrieve(db, { query: request.query.trim().slice(0, 1200), project: request.identity.project, scope: request.includeGlobal === true ? "both" : "project", limit: Math.max(1, Math.min(12, request.maxRecords ?? 8)), maxChars: Math.max(256, Math.min(16_000, request.maxChars ?? 6_000)), maxTokens: request.maxTokens, includeHistory: request.includeHistory === true, includeSuperseded: false });
  const records: StoredRecord[] = [];
  const diagnostics: string[] = [];
  for (const hit of result.hits) {
    const record = getRecord(db, hit.id);
    const allowedProject = record !== null && (record.project === request.identity.project || (request.includeGlobal === true && record.project === GLOBAL_PROJECT));
    if (!allowedProject) { diagnostics.push(`excluded:${hit.id}:scope`); continue; }
    // Project scope is shared by records without a session owner. A record
    // owned by another session is private and must not cross the session
    // boundary merely because its project matches the caller.
    const allowedSession = record.session_id === null || record.session_id === request.identity.session;
    if (!allowedSession) { diagnostics.push(`excluded:${hit.id}:session`); continue; }
    if (record.status === "SUPERSEDED" || record.superseded_by !== null) { diagnostics.push(`excluded:${hit.id}:superseded`); continue; }
    records.push(record);
  }
  if (records.length === 0 && result.diagnostics.no_hit_code) diagnostics.push(result.diagnostics.no_hit_code);
  return { records, diagnostics };
}

export class MemoryRetriever {
  retrieve(db: DatabaseSync, request: MemoryRetrievalRequest): MemoryRetrievalResult { return retrieveMemory(db, request); }
}
