import type { DatabaseSync } from "node:sqlite";

import { findConflicts, resolveConflict, type ConflictInput, type ResolvedConflict } from "./conflict.ts";
import { withTransaction } from "./store.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";

export const CONFLICT_ENGINE_VERSION = 1;
export const CONFLICT_OUTCOMES = ["CONFLICT", "RESOLVED"] as const;
export type ConflictOutcome = (typeof CONFLICT_OUTCOMES)[number];

export interface ConflictEvidenceClaim {
  id: string;
  project: string;
  kind: string;
  title: string;
  body: string;
  status: string;
  subject?: string | null;
  predicate?: string | null;
  scope?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  source_type?: string | null;
  evidence_strength?: number | null;
  verified_at?: string | null;
  evidence_state?: string | null;
  value?: unknown;
  fingerprint?: string | null;
}

export interface ConflictFinding {
  conflict_key: string;
  project: string;
  record_a: string;
  record_b: string;
  conflict_type: "VALUE_MISMATCH" | "TEXT_MARKER";
  outcome: ConflictOutcome;
  winner_id: string | null;
  loser_id: string | null;
  reason: string;
  evidence: {
    a: { id: string; status: string; evidence_state: string | null; source_type: string | null; verified_at: string | null };
    b: { id: string; status: string; evidence_state: string | null; source_type: string | null; verified_at: string | null };
    subject: string | null;
    predicate: string | null;
    scope: string | null;
    validity_overlap: boolean;
  };
  detected_at?: string;
  resolved_at?: string | null;
}

export interface ConflictDetectionResult {
  findings: ConflictFinding[];
  candidates: number;
  excluded_superseded: number;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function evidenceState(claim: ConflictEvidenceClaim): string {
  const state = text(claim.evidence_state);
  return state ?? "UNVERIFIABLE";
}

function instant(value: unknown): number | null {
  const parsed = text(value);
  if (parsed === null) return null;
  const ms = Date.parse(parsed);
  return Number.isFinite(ms) ? ms : null;
}

function validityOverlap(a: ConflictEvidenceClaim, b: ConflictEvidenceClaim): boolean {
  const fromA = instant(a.valid_from);
  const untilA = instant(a.valid_until);
  const fromB = instant(b.valid_from);
  const untilB = instant(b.valid_until);
  if (fromA === null && untilA === null && fromB === null && untilB === null) return true;
  if ((a.valid_from !== undefined && a.valid_from !== null && fromA === null)
    || (a.valid_until !== undefined && a.valid_until !== null && untilA === null)
    || (b.valid_from !== undefined && b.valid_from !== null && fromB === null)
    || (b.valid_until !== undefined && b.valid_until !== null && untilB === null)) return false;
  const left = Math.max(fromA ?? Number.NEGATIVE_INFINITY, fromB ?? Number.NEGATIVE_INFINITY);
  const right = Math.min(untilA ?? Number.POSITIVE_INFINITY, untilB ?? Number.POSITIVE_INFINITY);
  return left <= right;
}

function sameFacet(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a === b;
}

function valueHash(claim: ConflictEvidenceClaim): string | null {
  if (claim.fingerprint && claim.fingerprint.trim() !== "") return claim.fingerprint.trim().toLowerCase();
  if (claim.value === undefined) return null;
  return sha256Hex(canonicalJson(claim.value));
}

function valueConflict(a: ConflictEvidenceClaim, b: ConflictEvidenceClaim): boolean {
  const subject = text(a.subject);
  const predicate = text(a.predicate);
  const scope = text(a.scope);
  if (!sameFacet(subject, text(b.subject)) || !sameFacet(predicate, text(b.predicate))) return false;
  if (scope !== null && text(b.scope) !== null && scope !== text(b.scope)) return false;
  const left = valueHash(a);
  const right = valueHash(b);
  return left !== null && right !== null && left !== right;
}

function toConflictInput(claim: ConflictEvidenceClaim): ConflictInput {
  return { id: claim.id, title: claim.title, body: claim.body, kind: claim.kind, project: claim.project, status: claim.status };
}

function resolvedForPair(a: ConflictEvidenceClaim, b: ConflictEvidenceClaim, overlap: boolean): ResolvedConflict | null {
  const sourceA = text(a.source_type);
  const sourceB = text(b.source_type);
  const strengthA = typeof a.evidence_strength === "number" && Number.isFinite(a.evidence_strength) ? a.evidence_strength : null;
  const strengthB = typeof b.evidence_strength === "number" && Number.isFinite(b.evidence_strength) ? b.evidence_strength : null;
  if (sourceA === null || sourceB === null || strengthA === null || strengthB === null) return null;
  return resolveConflict({
    a: { id: a.id, source_type: sourceA, evidence_strength: strengthA, verified_at: a.verified_at },
    b: { id: b.id, source_type: sourceB, evidence_strength: strengthB, verified_at: b.verified_at },
    subject: {
      subject: text(a.subject) ?? "derived-claim",
      predicate: text(a.predicate) ?? "assertion",
      scope: text(a.scope) ?? a.project,
      validity_overlap: overlap,
    },
  });
}

function findingFor(a: ConflictEvidenceClaim, b: ConflictEvidenceClaim, type: ConflictFinding["conflict_type"], reason: string, overlap: boolean): ConflictFinding {
  const [left, right] = a.id <= b.id ? [a, b] : [b, a];
  const stateA = evidenceState(a);
  const stateB = evidenceState(b);
  const sourceStale = stateA !== "CURRENT" || stateB !== "CURRENT";
  let outcome: ConflictOutcome = "CONFLICT";
  let winner: string | null = null;
  let loser: string | null = null;
  let finalReason = reason;
  const explicitSourceChange = new Set(["STALE", "MISSING"]);
  if ((stateA === "CURRENT" && explicitSourceChange.has(stateB)) || (stateB === "CURRENT" && explicitSourceChange.has(stateA))) {
    const current = stateA === "CURRENT" ? a : b;
    const other = current === a ? b : a;
    outcome = "RESOLVED";
    winner = current.id;
    loser = other.id;
    finalReason = "freshness_priority";
  } else if (stateA === "CURRENT" && stateB === "CURRENT") {
    const proven = a.status === "PROVEN" ? a : b.status === "PROVEN" ? b : null;
    const weaker = proven === a ? b : proven === b ? a : null;
    if (proven !== null && weaker !== null && (weaker.status === "UNPROVEN" || weaker.status === "BLOCKED")) {
      outcome = "RESOLVED";
      winner = proven.id;
      loser = weaker.id;
      finalReason = "truth_status_priority";
    } else {
      const resolved = resolvedForPair(a, b, overlap);
      if (resolved?.outcome === "RESOLVED") {
        outcome = "RESOLVED";
        winner = resolved.winner;
        loser = resolved.loser;
        finalReason = resolved.reason;
      } else if (resolved?.reason) {
        finalReason = resolved.reason;
      }
    }
  } else {
    finalReason = "stale_or_unverifiable_evidence";
  }
  return {
    conflict_key: canonicalConflictKey(left, right, type),
    project: left.project,
    record_a: left.id,
    record_b: right.id,
    conflict_type: type,
    outcome,
    winner_id: winner,
    loser_id: loser,
    reason: finalReason,
    evidence: {
      a: { id: left.id, status: left.status, evidence_state: evidenceState(left), source_type: text(left.source_type), verified_at: text(left.verified_at) },
      b: { id: right.id, status: right.status, evidence_state: evidenceState(right), source_type: text(right.source_type), verified_at: text(right.verified_at) },
      subject: text(left.subject),
      predicate: text(left.predicate),
      scope: text(left.scope),
      validity_overlap: overlap,
    },
  };
}

export function canonicalConflictKey(a: ConflictEvidenceClaim | string, b: ConflictEvidenceClaim | string, type: string): string {
  const left = typeof a === "string" ? a : a.id;
  const right = typeof b === "string" ? b : b.id;
  const [first, second] = left <= right ? [left, right] : [right, left];
  return `${type}:${first}:${second}`;
}

export function detectConflicts(claims: readonly ConflictEvidenceClaim[]): ConflictDetectionResult {
  if (!Array.isArray(claims)) return { findings: [], candidates: 0, excluded_superseded: 0 };
  const live = claims.filter((claim) => claim.status !== "SUPERSEDED");
  const excluded = claims.length - live.length;
  const findings: ConflictFinding[] = [];
  for (let i = 0; i < live.length; i += 1) {
    for (let j = i + 1; j < live.length; j += 1) {
      const a = live[i]!;
      const b = live[j]!;
      if (a.project !== b.project || a.kind !== b.kind || !validityOverlap(a, b)) continue;
      const sameScope = text(a.scope) === null || text(b.scope) === null || text(a.scope) === text(b.scope);
      if (!sameScope) continue;
      let type: ConflictFinding["conflict_type"] | null = null;
      let reason = "";
      if (valueConflict(a, b)) {
        type = "VALUE_MISMATCH";
        reason = "same_subject_predicate_different_value";
      } else {
        const marker = findConflicts([toConflictInput(a), toConflictInput(b)])[0];
        if (marker !== undefined) {
          type = "TEXT_MARKER";
          reason = marker.reason;
        }
      }
      if (type !== null) findings.push(findingFor(a, b, type, reason, true));
    }
  }
  findings.sort((a, b) => a.conflict_key.localeCompare(b.conflict_key));
  return { findings, candidates: claims.length, excluded_superseded: excluded };
}

export function ensureConflictSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conflict_findings (
      conflict_key TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      record_a TEXT NOT NULL,
      record_b TEXT NOT NULL,
      conflict_type TEXT NOT NULL,
      outcome TEXT NOT NULL,
      winner_id TEXT,
      loser_id TEXT,
      reason TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      detected_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS conflict_findings_project ON conflict_findings(project, conflict_key);
    CREATE TABLE IF NOT EXISTS conflict_finding_history (
      history_id TEXT PRIMARY KEY,
      conflict_key TEXT NOT NULL REFERENCES conflict_findings(conflict_key) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      UNIQUE(conflict_key, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS conflict_finding_history_lookup ON conflict_finding_history(conflict_key, recorded_at);
  `);
}

function resultFingerprint(result: ConflictFinding): string {
  return sha256Hex(canonicalJson({
    conflict_key: result.conflict_key,
    project: result.project,
    record_a: result.record_a,
    record_b: result.record_b,
    conflict_type: result.conflict_type,
    outcome: result.outcome,
    winner_id: result.winner_id,
    loser_id: result.loser_id,
    reason: result.reason,
    evidence: result.evidence,
  }));
}

export function persistConflictResults(db: DatabaseSync, results: readonly ConflictFinding[], now = new Date().toISOString()): ConflictFinding[] {
  ensureConflictSchema(db);
  return withTransaction(db, () => results.map((input) => {
    const result = { ...input, detected_at: input.detected_at ?? now, resolved_at: input.outcome === "RESOLVED" ? now : null };
    const fingerprint = resultFingerprint(result);
    db.prepare(`INSERT INTO conflict_findings(conflict_key,project,record_a,record_b,conflict_type,outcome,winner_id,loser_id,reason,evidence_json,detected_at,resolved_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(conflict_key) DO UPDATE SET project=excluded.project,record_a=excluded.record_a,record_b=excluded.record_b,conflict_type=excluded.conflict_type,outcome=excluded.outcome,winner_id=excluded.winner_id,loser_id=excluded.loser_id,reason=excluded.reason,evidence_json=excluded.evidence_json,resolved_at=excluded.resolved_at`).run(
      result.conflict_key, result.project, result.record_a, result.record_b, result.conflict_type, result.outcome, result.winner_id, result.loser_id, result.reason, JSON.stringify(result.evidence), result.detected_at, result.resolved_at,
    );
    const historyId = `conflict_history_${sha256Hex(`${result.conflict_key}:${fingerprint}`).slice(0, 24)}`;
    db.prepare(`INSERT INTO conflict_finding_history(history_id,conflict_key,fingerprint,outcome,reason,evidence_json,recorded_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(conflict_key,fingerprint) DO NOTHING`).run(historyId, result.conflict_key, fingerprint, result.outcome, result.reason, JSON.stringify(result.evidence), now);
    recordDependencyMutationIfAvailable(db, {
      eventId: `conflict:${result.conflict_key}:${fingerprint.slice(0, 48)}`,
      project: result.project,
      scope: "project",
      type: "conflict",
      id: result.conflict_key,
      // A finding is an upserted projection. Keep the dependency event
      // operation stable so replaying the same fingerprint is idempotent even
      // after the first call has materialized the row.
      operation: "UPDATE",
      payload: {
        record_a: result.record_a,
        record_b: result.record_b,
        outcome: result.outcome,
        winner_id: result.winner_id,
        loser_id: result.loser_id,
        fingerprint,
      },
      at: now,
    });
    // A newly materialized finding may not have been present when an older
    // context snapshot was registered, so that snapshot cannot depend on the
    // conflict row yet. Bump the two record dependencies in the same
    // transaction; contexts containing either record are therefore dirtied
    // without invalidating unrelated records or projects. The event ids are
    // fingerprinted, making retries idempotent just like the conflict event.
    for (const recordId of new Set([result.record_a, result.record_b])) {
      if (typeof recordId !== "string" || recordId.trim() === "") continue;
      recordDependencyMutationIfAvailable(db, {
        eventId: `conflict-record:${sha256Hex(`${result.conflict_key}:${recordId}:${fingerprint}`).slice(0, 64)}`,
        project: result.project,
        scope: "project",
        type: "record",
        id: recordId,
        operation: "UPDATE",
        payload: { conflict_key: result.conflict_key, fingerprint },
        at: now,
      });
    }
    return result;
  }));
}

export function detectAndPersistConflicts(db: DatabaseSync, claims: readonly ConflictEvidenceClaim[], now = new Date().toISOString()): ConflictDetectionResult {
  const detection = detectConflicts(claims);
  persistConflictResults(db, detection.findings, now);
  return detection;
}

export function readConflictFindings(db: DatabaseSync, project?: string): ConflictFinding[] {
  ensureConflictSchema(db);
  const rows = (project === undefined
    ? db.prepare("SELECT * FROM conflict_findings ORDER BY project, conflict_key").all()
    : db.prepare("SELECT * FROM conflict_findings WHERE project=? ORDER BY conflict_key").all(project)) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    conflict_key: String(row.conflict_key), project: String(row.project), record_a: String(row.record_a), record_b: String(row.record_b),
    conflict_type: String(row.conflict_type) as ConflictFinding["conflict_type"], outcome: String(row.outcome) as ConflictOutcome,
    winner_id: row.winner_id === null ? null : String(row.winner_id), loser_id: row.loser_id === null ? null : String(row.loser_id), reason: String(row.reason),
    evidence: JSON.parse(String(row.evidence_json)) as ConflictFinding["evidence"], detected_at: String(row.detected_at), resolved_at: row.resolved_at === null ? null : String(row.resolved_at),
  }));
}
