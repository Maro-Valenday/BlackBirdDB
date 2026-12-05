import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";

export const EVIDENCE_FRESHNESS_STATES = ["CURRENT", "STALE", "MISSING", "UNVERIFIABLE", "CONFLICTED", "PENDING"] as const;
export type EvidenceFreshnessState = (typeof EVIDENCE_FRESHNESS_STATES)[number];
export type EvidenceCheckReason =
  | "hash_match" | "unrelated_source_change" | "relevant_source_changed" | "missing_fingerprint"
  | "source_missing" | "source_outside_root" | "secret_source" | "source_too_large"
  | "source_unreadable" | "invalid_utf8" | "symbol_missing" | "symbol_unverifiable";

export interface EvidenceSourceInput {
  recordId: string;
  project: string;
  root: string;
  sourcePath: string;
  symbol?: string | null;
  expectedFileHash?: string | null;
  expectedFragmentHash?: string | null;
  operationKey?: string;
  checkedAt?: string;
}

export interface EvidenceCheckResult {
  recordId: string;
  project: string;
  sourceRef: string;
  sourcePath: string;
  symbol: string | null;
  state: EvidenceFreshnessState;
  reason: EvidenceCheckReason;
  expectedFileHash: string | null;
  expectedFragmentHash: string | null;
  observedFileHash: string | null;
  observedFragmentHash: string | null;
  sourceChanged: boolean;
  checkedAt: string;
  operationKey: string;
}

export interface PersistedEvidenceFreshness extends EvidenceCheckResult {
  evidenceId: string;
}

const MAX_SOURCE_BYTES = 1_048_576;
const SECRET_BASENAME = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.git(?:config|credentials)?|\.ssh|(?:auth|credential|credentials|secret|token|private|access[_-]?token|api[_-]?key)(?:[._-].*)?|id_(?:rsa|ed25519|ecdsa|dsa))$/iu;
const SECRET_EXTENSION = /\.(?:pem|key|p12|pfx|kdbx)$/iu;
const SECRET_DIRECTORY = /^(?:\.git|\.ssh|credentials?|secrets?|private|tokens?)$/iu;

export function sha256Text(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function cleanHash(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value.trim()) ? value.trim().toLowerCase() : null;
}

export function canonicalEvidenceDescriptor(input: Pick<EvidenceSourceInput, "project" | "sourcePath" | "symbol">): string {
  return JSON.stringify({ project: String(input.project), sourcePath: String(input.sourcePath).replaceAll("\\", "/"), symbol: input.symbol ?? null });
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function rejectPath(root: string, sourcePath: string): EvidenceCheckReason | null {
  if (sourcePath.includes("\0") || isAbsolute(sourcePath)) return "source_outside_root";
  const parts = sourcePath.replaceAll("\\", "/").split("/");
  if (parts.some((part) => part === "..")) return "source_outside_root";
  if (parts.slice(0, -1).some((part) => SECRET_DIRECTORY.test(part))) return "secret_source";
  const name = basename(sourcePath);
  if (SECRET_BASENAME.test(name) || SECRET_EXTENSION.test(name)) return "secret_source";
  const target = resolve(root, sourcePath);
  if (!inside(root, target)) return "source_outside_root";
  return null;
}

function extractSymbol(text: string, symbol: string): string | null {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:function|class|interface|type|const|let|var)?\\s+${escaped}\\b`, "u").exec(text);
  if (!match) return null;
  const start = match.index;
  const brace = text.indexOf("{", start + match[0].length);
  if (brace < 0) return null;
  let depth = 0;
  let quote = "";
  let lineComment = false;
  let blockComment = false;
  for (let i = brace; i < text.length; i += 1) {
    const c = text[i]!;
    const n = text[i + 1] ?? "";
    if (lineComment) { if (c === "\n") lineComment = false; continue; }
    if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i += 1; } continue; }
    if (quote !== "") { if (c === "\\") { i += 1; continue; } if (c === quote) quote = ""; continue; }
    if (c === "/" && n === "/") { lineComment = true; i += 1; continue; }
    if (c === "/" && n === "*") { blockComment = true; i += 1; continue; }
    if (c === "\"" || c === "'" || c === "`") { quote = c; continue; }
    if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export function inspectEvidenceSource(input: EvidenceSourceInput): EvidenceCheckResult {
  const sourcePath = String(input.sourcePath ?? "").replaceAll("\\", "/");
  const symbol = input.symbol === undefined || input.symbol === null || input.symbol.trim() === "" ? null : input.symbol.trim();
  const expectedFileHash = cleanHash(input.expectedFileHash);
  const expectedFragmentHash = cleanHash(input.expectedFragmentHash);
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  const descriptor = { recordId: String(input.recordId), project: String(input.project), sourceRef: sourcePath, sourcePath, symbol };
  const base = (state: EvidenceFreshnessState, reason: EvidenceCheckReason, file: string | null = null, fragment: string | null = null, changed = false): EvidenceCheckResult => {
    const operationKey = input.operationKey ?? sha256Text(JSON.stringify({ descriptor, expectedFileHash, expectedFragmentHash, state, reason, file, fragment }));
    return { ...descriptor, state, reason, expectedFileHash, expectedFragmentHash, observedFileHash: file, observedFragmentHash: fragment, sourceChanged: changed, checkedAt, operationKey };
  };
  const root = resolve(String(input.root));
  const rootReal = (() => { try { return realpathSync.native(root); } catch { return root; } })();
  try {
    if (!existsSync(root) || !statSync(root).isDirectory() || !inside(root, rootReal)) {
      return base("UNVERIFIABLE", "source_unreadable");
    }
  } catch {
    return base("UNVERIFIABLE", "source_unreadable");
  }
  const pathReason = rejectPath(rootReal, sourcePath);
  if (pathReason) return base("UNVERIFIABLE", pathReason);
  const target = resolve(rootReal, sourcePath);
  if (!existsSync(target)) return base("MISSING", "source_missing");
  try {
    if (!inside(rootReal, realpathSync.native(target))) return base("UNVERIFIABLE", "source_outside_root");
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return base("UNVERIFIABLE", stat.size > MAX_SOURCE_BYTES ? "source_too_large" : "source_unreadable");
    const bytes = readFileSync(target);
    if (bytes.byteLength > MAX_SOURCE_BYTES) return base("UNVERIFIABLE", "source_too_large");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return base("UNVERIFIABLE", "invalid_utf8"); }
    const observedFileHash = sha256Text(bytes);
    let observedFragmentHash: string | null = null;
    if (symbol !== null) {
      const fragment = extractSymbol(text, symbol);
      if (fragment === null) return base("UNVERIFIABLE", "symbol_missing", observedFileHash, null, expectedFileHash !== observedFileHash);
      observedFragmentHash = sha256Text(fragment);
    }
    if (expectedFileHash === null && (symbol === null || expectedFragmentHash === null)) return base("UNVERIFIABLE", "missing_fingerprint", observedFileHash, observedFragmentHash);
    const fileChanged = expectedFileHash !== null && expectedFileHash !== observedFileHash;
    const fragmentChanged = symbol !== null && expectedFragmentHash !== null && expectedFragmentHash !== observedFragmentHash;
    if (fragmentChanged || (symbol === null && fileChanged)) {
      return base("STALE", "relevant_source_changed", observedFileHash, observedFragmentHash, true);
    }
    if (fileChanged) return base("CURRENT", "unrelated_source_change", observedFileHash, observedFragmentHash, true);
    return base("CURRENT", "hash_match", observedFileHash, observedFragmentHash, false);
  } catch {
    return base("UNVERIFIABLE", "source_unreadable");
  }
}

export function ensureFreshnessSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS evidence_freshness (
      evidence_id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL,
      project TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      source_path TEXT NOT NULL,
      symbol TEXT,
      expected_file_hash TEXT,
      expected_fragment_hash TEXT,
      observed_file_hash TEXT,
      observed_fragment_hash TEXT,
      state TEXT NOT NULL,
      reason TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      operation_key TEXT NOT NULL,
      UNIQUE(record_id, source_ref, symbol)
    );
    CREATE INDEX IF NOT EXISTS evidence_freshness_record ON evidence_freshness(record_id, checked_at);
    CREATE TABLE IF NOT EXISTS evidence_freshness_history (
      history_id TEXT PRIMARY KEY,
      evidence_id TEXT NOT NULL REFERENCES evidence_freshness(evidence_id) ON DELETE CASCADE,
      state TEXT NOT NULL,
      reason TEXT NOT NULL,
      observed_file_hash TEXT,
      observed_fragment_hash TEXT,
      checked_at TEXT NOT NULL,
      operation_key TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS evidence_freshness_history_lookup ON evidence_freshness_history(evidence_id, checked_at);
  `);
}

function hasFreshnessTable(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
}

function evidenceId(result: EvidenceCheckResult): string {
  return `evf_${sha256Text(canonicalEvidenceDescriptor({ project: result.project, sourcePath: result.sourcePath, symbol: result.symbol }) + ":" + result.recordId).slice(0, 32)}`;
}

function rowToResult(row: Record<string, unknown>): PersistedEvidenceFreshness {
  return {
    evidenceId: String(row.evidence_id), recordId: String(row.record_id), project: String(row.project), sourceRef: String(row.source_ref), sourcePath: String(row.source_path),
    symbol: row.symbol === null ? null : String(row.symbol), expectedFileHash: row.expected_file_hash === null ? null : String(row.expected_file_hash), expectedFragmentHash: row.expected_fragment_hash === null ? null : String(row.expected_fragment_hash), observedFileHash: row.observed_file_hash === null ? null : String(row.observed_file_hash), observedFragmentHash: row.observed_fragment_hash === null ? null : String(row.observed_fragment_hash), state: String(row.state) as EvidenceFreshnessState, reason: String(row.reason) as EvidenceCheckReason, sourceChanged: String(row.reason) !== "hash_match", checkedAt: String(row.checked_at), operationKey: String(row.operation_key),
  };
}

export function readEvidenceFreshness(db: DatabaseSync, recordId: string): PersistedEvidenceFreshness[] {
  // Context Bridge workers use a read-only SQLite handle. Optional freshness
  // metadata must never make a read request issue DDL or fail on a legacy V22
  // database that has not provisioned the additive tables yet.
  if (!hasFreshnessTable(db, "evidence_freshness")) return [];
  return (db.prepare("SELECT * FROM evidence_freshness WHERE record_id=? ORDER BY source_ref, symbol, checked_at, evidence_id").all(recordId) as Array<Record<string, unknown>>).map(rowToResult);
}

export function readEvidenceFreshnessHistory(db: DatabaseSync, evidenceIdValue: string): Array<Record<string, unknown>> {
  if (!hasFreshnessTable(db, "evidence_freshness_history")) return [];
  return db.prepare("SELECT * FROM evidence_freshness_history WHERE evidence_id=? ORDER BY checked_at, history_id").all(evidenceIdValue) as Array<Record<string, unknown>>;
}

export function verifyEvidenceSource(db: DatabaseSync, input: EvidenceSourceInput): PersistedEvidenceFreshness {
  const result = inspectEvidenceSource(input);
  ensureFreshnessSchema(db);
  const id = evidenceId(result);
  db.exec("BEGIN IMMEDIATE");
  try {
    // SQLite treats NULL values as distinct in a UNIQUE constraint. Resolve
    // the nullable-symbol case explicitly so file-level evidence remains
    // idempotent even on the original additive schema.
    const previous = db.prepare("SELECT * FROM evidence_freshness WHERE record_id=? AND source_ref=? AND symbol IS ? ORDER BY evidence_id LIMIT 1").get(result.recordId, result.sourceRef, result.symbol) as Record<string, unknown> | undefined;
    if (previous === undefined) {
      db.prepare(`INSERT INTO evidence_freshness(evidence_id,record_id,project,source_ref,source_path,symbol,expected_file_hash,expected_fragment_hash,observed_file_hash,observed_fragment_hash,state,reason,checked_at,operation_key)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, result.recordId, result.project, result.sourceRef, result.sourcePath, result.symbol, result.expectedFileHash, result.expectedFragmentHash, result.observedFileHash, result.observedFragmentHash, result.state, result.reason, result.checkedAt, result.operationKey);
    } else {
      db.prepare(`UPDATE evidence_freshness SET project=?,source_path=?,expected_file_hash=?,expected_fragment_hash=?,observed_file_hash=?,observed_fragment_hash=?,state=?,reason=?,checked_at=?,operation_key=? WHERE evidence_id=?`).run(result.project, result.sourcePath, result.expectedFileHash, result.expectedFragmentHash, result.observedFileHash, result.observedFragmentHash, result.state, result.reason, result.checkedAt, result.operationKey, String(previous.evidence_id));
    }
    const changed = previous === undefined
      || String(previous.state) !== result.state
      || String(previous.reason) !== result.reason
      || String(previous.expected_file_hash ?? "") !== String(result.expectedFileHash ?? "")
      || String(previous.expected_fragment_hash ?? "") !== String(result.expectedFragmentHash ?? "")
      || String(previous.observed_file_hash ?? "") !== String(result.observedFileHash ?? "")
      || String(previous.observed_fragment_hash ?? "") !== String(result.observedFragmentHash ?? "");
    if (changed) {
      // The same source can legitimately return to a previous fingerprint. The
      // request key remains idempotent for repeated checks, while the transition
      // key preserves that distinct state change in immutable history.
      const previousState = previous === undefined ? null : {
        state: previous.state ?? null,
        reason: previous.reason ?? null,
        observedFileHash: previous.observed_file_hash ?? null,
        observedFragmentHash: previous.observed_fragment_hash ?? null,
      };
      const historyOperationKey = sha256Text(JSON.stringify({
        operationKey: result.operationKey,
        previousState,
        nextState: result.state,
        nextReason: result.reason,
        observedFileHash: result.observedFileHash,
        observedFragmentHash: result.observedFragmentHash,
      }));
      db.prepare("INSERT INTO evidence_freshness_history(history_id,evidence_id,state,reason,observed_file_hash,observed_fragment_hash,checked_at,operation_key) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(operation_key) DO NOTHING").run(`evfh_${historyOperationKey.slice(0, 32)}`, id, result.state, result.reason, result.observedFileHash, result.observedFragmentHash, result.checkedAt, historyOperationKey);
      recordDependencyMutationIfAvailable(db, {
        eventId: `evidence:${id}:${historyOperationKey.slice(0, 48)}`,
        project: result.project,
        scope: "project",
        type: "evidence",
        id,
        operation: previous === undefined ? "CREATE" : "UPDATE",
        payload: {
          record_id: result.recordId,
          state: result.state,
          reason: result.reason,
          observed_file_hash: result.observedFileHash,
          observed_fragment_hash: result.observedFragmentHash,
        },
        at: result.checkedAt,
      });
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* preserve original error */ } throw error; }
  const row = db.prepare("SELECT * FROM evidence_freshness WHERE evidence_id=?").get(id) as Record<string, unknown>;
  return rowToResult(row);
}
