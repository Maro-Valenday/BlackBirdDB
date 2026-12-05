import type { DatabaseSync } from "node:sqlite";

import { ALLOWED_EVIDENCE_KINDS } from "./evidence.ts";
import { currentInvariantContext, getEngineeringInvariant } from "./engineering-invariants.ts";
import {
  CODEBASE_MAP_ANALYZER_VERSION,
  findCodebaseSymbol,
  getCodebaseFile,
  getCodebaseMapStats,
} from "./codebase-map.ts";
import { addLink, type LinkRelation } from "./cluster-meta.ts";
import { readLifecycle, retractRecord, supersedeRecord } from "./lifecycle.ts";
import { containsToken, normalizeQuery } from "./normalize.ts";
import { retrieve } from "./retrieval.ts";
import { fail } from "./store.ts";
import { hardTruncate, redactCredentials } from "./telemetry.ts";
import { GLOBAL_PROJECT, getRecord, normalizeLimit, saveRecord, type StoredRecord } from "./records.ts";

export const ERROR_MEMORY_STATES = Object.freeze([
  "OBSERVED", "HYPOTHESIS", "FIXED_UNVERIFIED", "VERIFIED", "SUPERSEDED", "CONTESTED",
] as const);
export const ERROR_MEMORY_OPERATIONS = Object.freeze(["save", "search", "get", "update", "confirm", "contest", "supersede"] as const);
export type ErrorMemoryState = (typeof ERROR_MEMORY_STATES)[number];

const NAMESPACE = "error_memory";
const VERSION = 1;
const MAX_LIST_ITEMS = 8;
const MAX_SYMPTOM_CHARS = 500;
// FTS5 OR-matches each query token, so common words alone are weak error evidence.
const LOW_SIGNAL_SEARCH_TERMS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "before", "by", "during", "error", "errors",
  "failed", "failure", "failures", "for", "from", "how", "in", "is", "it", "of", "on", "or",
  "problem", "problems", "test", "tests", "the", "this", "that", "to", "too", "was", "were", "with",
]);

function reportsPassingTests(result: string): boolean {
  const normalized = result.toLowerCase();
  const withoutZeroCancellations = normalized
    .replace(/\b0\s+(?:(?:tests?|checks?)\s+)?(?:cancelled|canceled)\b/gu, " ")
    .replace(/\b(?:cancelled|canceled)\s*[:=]?\s*0\b/gu, " ");
  if (
    /\b(?:no|zero)\s+(?:(?:tests?|checks?)\s+)?pass(?:ed|es)?\b/u.test(normalized) ||
    /\b(?:not|never|did not|does not|failed to)\s+pass(?:ed|es)?\b/u.test(normalized) ||
    /\b(?:no|zero)\s+(?:(?:tests?|checks?)\s+)?success(?:es|ful(?:ly)?)?\b/u.test(normalized) ||
    /\b(?:not|never|did not|does not|failed to)\s+(?:be\s+)?successful(?:ly)?\b/u.test(normalized) ||
    /\bunsuccessful(?:ly)?\b/u.test(normalized) ||
    /\bsuccess(?:ful(?:ly)?)?\s*[:=]\s*(?:false|no|0)\b/u.test(normalized) ||
    /\b(?:incomplete|interrupted|aborted|cancelled|canceled|timed\s+out|terminated\s+prematurely)\b/u.test(withoutZeroCancellations)
  ) return false;
  const withoutZeroFailures = normalized
    .replace(/\b0\s+(?:(?:tests?|checks?)\s+)?(?:fail|failed|failure|failures)\b/gu, " ")
    .replace(/\b(?:fail|failed|failure|failures)\s*[:=]?\s*0\b/gu, " ")
    .replace(/\bno\s+(?:(?:tests?|checks?)\s+)?failures?\b/gu, " ");
  if (/\b(?:fail|failed|failure|failures)\b/u.test(withoutZeroFailures)) return false;
  if (/\b[1-9]\d*\s+(?:tests?\s+)?errors?\b/u.test(normalized)) return false;

  const positivePassCount =
    /\b[1-9]\d*\s+(?:tests?\s+)?pass(?:ed|es)?\b/u.test(normalized) ||
    /\bpass(?:ed)?\s*[:=]?\s*[1-9]\d*\b/u.test(normalized);
  const zeroPassCount = /\b0\s+(?:tests?\s+)?passed\b/u.test(normalized) || /\bpassed\s*[:=]?\s*0\b/u.test(normalized);
  if (zeroPassCount && !positivePassCount) return false;

  return positivePassCount ||
    /\b(?:all\s+)?(?:tests?|checks?)\s+passed\b/u.test(normalized);
}

function evidenceContainsExactResult(evidence: string, result: string): boolean {
  const normalizedEvidence = evidence.toLowerCase();
  const normalizedResult = result.toLowerCase();
  let start = normalizedEvidence.indexOf(normalizedResult);
  while (start !== -1) {
    const end = start + normalizedResult.length;
    const before = start === 0 ? "" : Array.from(normalizedEvidence.slice(0, start)).at(-1) ?? "";
    const after = Array.from(normalizedEvidence.slice(end))[0] ?? "";
    if (!/[\p{L}\p{N}_]/u.test(before) && !/[\p{L}\p{N}_]/u.test(after)) return true;
    start = normalizedEvidence.indexOf(normalizedResult, start + 1);
  }
  return false;
}

export interface ErrorCodeReference {
  path: string;
  symbol: string | null;
  verified_by: string;
}

export interface ErrorMemoryEntry {
  version: 1;
  state: "OBSERVED" | "HYPOTHESIS" | "FIXED_UNVERIFIED" | "VERIFIED";
  symptoms: string[];
  error_code: string | null;
  context: string | null;
  technology: string[];
  cause: string | null;
  cause_confidence: "hypothesis" | "confirmed" | null;
  fix: string | null;
  verification: {
    command: string;
    result: string;
    outcome: "unconfirmed" | "passed";
    evidence_kind: string | null;
    recorded_at: string;
    asserted_by: "caller";
    confirmation_method: "evidence_backed" | null;
  } | null;
  code_refs: ErrorCodeReference[];
  invariant_refs: string[];
  origin_reference: string | null;
}

export interface ErrorMemoryWriteInput {
  project: string;
  sessionId?: string | null;
  codebaseRoot?: string;
  state?: unknown;
  symptoms?: unknown;
  errorCode?: unknown;
  context?: unknown;
  technology?: unknown;
  cause?: unknown;
  causeConfidence?: unknown;
  fix?: unknown;
  testCommand?: unknown;
  testResult?: unknown;
  codeRefs?: unknown;
  invariantRefs?: unknown;
  originReference?: unknown;
  evidence?: unknown;
  evidenceKind?: unknown;
}

export interface ErrorMemoryPatchInput extends Omit<ErrorMemoryWriteInput, "project" | "sessionId"> {
  recordId: string;
}

function fieldText(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) fail("ERROR_MEMORY_FIELD_INVALID", `${field} is required`, { field });
    return null;
  }
  if (typeof value !== "string") fail("ERROR_MEMORY_FIELD_INVALID", `${field} must be a string`, { field });
  const redacted = redactCredentials(value).trim();
  if (redacted === "") {
    if (required) fail("ERROR_MEMORY_FIELD_INVALID", `${field} must not be empty after redaction`, { field });
    return null;
  }
  if (Array.from(redacted).length > max) {
    fail("ERROR_MEMORY_FIELD_INVALID", `${field} exceeds ${max} characters`, { field, max });
  }
  return redacted;
}

function fieldList(value: unknown, field: string, maxItemChars: number, required = false): string[] {
  if (value === undefined || value === null) {
    if (required) fail("ERROR_MEMORY_FIELD_INVALID", `${field} must contain at least one item`, { field });
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) {
    fail("ERROR_MEMORY_FIELD_INVALID", `${field} must be an array with at most ${MAX_LIST_ITEMS} items`, { field, max: MAX_LIST_ITEMS });
  }
  const output = value.map((item, index) => fieldText(item, `${field}[${index}]`, maxItemChars, true) as string);
  const unique = [...new Set(output)];
  if (required && unique.length === 0) fail("ERROR_MEMORY_FIELD_INVALID", `${field} must contain at least one item`, { field });
  return unique;
}

function stateValue(value: unknown, fallback: string): Exclude<ErrorMemoryEntry["state"], "VERIFIED"> {
  const state = value === undefined || value === null ? fallback : value;
  if (state === "OBSERVED" || state === "HYPOTHESIS" || state === "FIXED_UNVERIFIED") return state;
  fail("ERROR_MEMORY_STATE_INVALID", `state must be OBSERVED, HYPOTHESIS, or FIXED_UNVERIFIED`, { state });
}

function validateCodeReferences(value: unknown, codebaseRoot: string | undefined): ErrorCodeReference[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) {
    fail("ERROR_MEMORY_FIELD_INVALID", `code_refs must be an array with at most ${MAX_LIST_ITEMS} items`, { field: "code_refs" });
  }
  if (value.length === 0) return [];
  if (typeof codebaseRoot !== "string" || codebaseRoot.trim() === "") {
    fail("ERROR_MEMORY_CODEBASE_ROOT_REQUIRED", "code_refs require an explicit codebase_root; BBDB does not infer a project root");
  }
  const stats = getCodebaseMapStats(codebaseRoot, { verifyFreshness: true });
  const freshness = (stats["freshness_check"] as Record<string, unknown> | undefined)?.["freshness"];
  if (freshness !== "current_at_check") {
    fail("ERROR_MEMORY_CODEBASE_STALE", `code references require a current index; freshness is ${String(freshness)}`, { freshness });
  }
  const references: ErrorCodeReference[] = [];
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      fail("ERROR_MEMORY_FIELD_INVALID", `code_refs[${index}] must be an object`, { field: `code_refs[${index}]` });
    }
    const ref = raw as Record<string, unknown>;
    const path = fieldText(ref["path"], `code_refs[${index}].path`, 300, true) as string;
    const file = getCodebaseFile(codebaseRoot, path, { limit: 20 });
    const fileDetails = file["file"] as Record<string, unknown> | undefined;
    const storedPath = String(fileDetails?.["path"] ?? "");
    if (storedPath !== path.replace(/\\/g, "/")) {
      fail("ERROR_MEMORY_CODE_REFERENCE_INVALID", `codebase map did not confirm path ${path}`, { path });
    }
    const symbol = fieldText(ref["symbol"], `code_refs[${index}].symbol`, 200);
    if (symbol !== null) {
      const result = findCodebaseSymbol(codebaseRoot, symbol, { limit: 20 });
      const rows = Array.isArray(result["results"]) ? result["results"] as Array<Record<string, unknown>> : [];
      if (!rows.some((row) => row["path"] === storedPath && row["name"] === symbol)) {
        fail("ERROR_MEMORY_CODE_REFERENCE_INVALID", `codebase map did not confirm symbol ${symbol} in ${storedPath}`, { path: storedPath, symbol });
      }
    }
    references.push({ path: storedPath, symbol, verified_by: CODEBASE_MAP_ANALYZER_VERSION });
  }
  return references;
}

function validateInvariantReferences(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) {
    fail("ERROR_MEMORY_FIELD_INVALID", `invariant_refs must be an array with at most ${MAX_LIST_ITEMS} items`, { field: "invariant_refs" });
  }
  const ids = fieldList(value, "invariant_refs", 60).map((id) => id.toUpperCase());
  for (const id of ids) {
    if (getEngineeringInvariant(id) === null) {
      fail("ERROR_MEMORY_INVARIANT_REFERENCE_INVALID", `invariant_refs contains no current confirmed rule ${id}`, { id });
    }
  }
  return ids;
}

function buildEntry(input: ErrorMemoryWriteInput, now: Date, previous?: ErrorMemoryEntry): ErrorMemoryEntry {
  const state = stateValue(input.state, previous?.state ?? "OBSERVED");
  const symptoms = input.symptoms === undefined && previous !== undefined
    ? previous.symptoms
    : fieldList(input.symptoms, "symptoms", MAX_SYMPTOM_CHARS, true);
  const errorCode = input.errorCode === undefined && previous !== undefined
    ? previous.error_code
    : fieldText(input.errorCode, "error_code", 120);
  const context = input.context === undefined && previous !== undefined
    ? previous.context
    : fieldText(input.context, "context", 1000);
  const technology = input.technology === undefined && previous !== undefined
    ? previous.technology
    : fieldList(input.technology, "technology", 80);
  const cause = input.cause === undefined && previous !== undefined
    ? previous.cause
    : fieldText(input.cause, "cause", 1200);
  let causeConfidence = input.causeConfidence === undefined && previous !== undefined
    ? previous.cause_confidence
    : input.causeConfidence;
  if (causeConfidence === undefined || causeConfidence === null) causeConfidence = cause === null ? null : "hypothesis";
  if (causeConfidence !== null && causeConfidence !== "hypothesis" && causeConfidence !== "confirmed") {
    fail("ERROR_MEMORY_FIELD_INVALID", "cause_confidence must be hypothesis or confirmed", { field: "cause_confidence" });
  }
  if ((cause === null) !== (causeConfidence === null)) {
    fail("ERROR_MEMORY_FIELD_INVALID", "cause and cause_confidence must be supplied together", { field: "cause" });
  }
  if (state === "HYPOTHESIS" && causeConfidence !== "hypothesis") {
    fail("ERROR_MEMORY_CAUSE_REQUIRED", "HYPOTHESIS requires a cause with cause_confidence=hypothesis");
  }
  const fix = input.fix === undefined && previous !== undefined
    ? previous.fix
    : fieldText(input.fix, "fix", 1500);
  if (state === "FIXED_UNVERIFIED" && fix === null) {
    fail("ERROR_MEMORY_FIX_REQUIRED", `${state} requires a concrete fix description`);
  }

  const originReference = input.originReference === undefined && previous !== undefined
    ? previous.origin_reference
    : fieldText(input.originReference, "origin_reference", 300);
  const codeRefs = input.codeRefs === undefined && previous !== undefined
    ? previous.code_refs
    : validateCodeReferences(input.codeRefs, input.codebaseRoot);
  const invariantRefs = input.invariantRefs === undefined && previous !== undefined
    ? previous.invariant_refs
    : validateInvariantReferences(input.invariantRefs);

  let verification = previous?.verification ?? null;
  const command = input.testCommand === undefined ? null : fieldText(input.testCommand, "test_command", 500, true);
  const result = input.testResult === undefined ? null : fieldText(input.testResult, "test_result", 1000, true);
  if ((command === null) !== (result === null)) {
    fail("ERROR_MEMORY_VERIFICATION_REQUIRED", "test_command and test_result must be supplied together");
  }
  if (command !== null && result !== null) {
    verification = {
      command,
      result,
      outcome: "unconfirmed",
      evidence_kind: input.evidenceKind === undefined ? previous?.verification?.evidence_kind ?? null : String(input.evidenceKind),
      recorded_at: now.toISOString(),
      asserted_by: "caller",
      confirmation_method: null,
    };
  }
  if (input.evidenceKind !== undefined && !(ALLOWED_EVIDENCE_KINDS as readonly unknown[]).includes(input.evidenceKind)) {
    fail("ERROR_MEMORY_FIELD_INVALID", `evidence_kind must be one of ${ALLOWED_EVIDENCE_KINDS.join(", ")}`, { field: "evidence_kind" });
  }
  if (verification !== null && input.evidenceKind !== undefined) verification.evidence_kind = String(input.evidenceKind);

  return {
    version: VERSION,
    state,
    symptoms,
    error_code: errorCode,
    context,
    technology,
    cause,
    cause_confidence: causeConfidence,
    fix,
    verification,
    code_refs: codeRefs,
    invariant_refs: invariantRefs,
    origin_reference: originReference,
  };
}

function entryFrom(record: StoredRecord): ErrorMemoryEntry {
  const raw = record.meta[NAMESPACE];
  if (record.kind !== "failure" || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("ERROR_MEMORY_RECORD_NOT_FOUND", `record ${record.id} is not an Error Memory V1 record`, { record_id: record.id });
  }
  const entry = raw as Record<string, unknown>;
  const persistedState = String(entry["state"]);
  const persistedInvariantRefs = entry["invariant_refs"] === undefined ? [] : entry["invariant_refs"];
  if (
    entry["version"] !== VERSION ||
    !["OBSERVED", "HYPOTHESIS", "FIXED_UNVERIFIED", "VERIFIED"].includes(persistedState) ||
    !Array.isArray(entry["symptoms"]) || !entry["symptoms"].every((value) => typeof value === "string") ||
    !Array.isArray(entry["technology"]) || !entry["technology"].every((value) => typeof value === "string") ||
    !Array.isArray(entry["code_refs"]) ||
    !Array.isArray(persistedInvariantRefs) || !persistedInvariantRefs.every((value) => typeof value === "string") ||
    !(entry["error_code"] === null || typeof entry["error_code"] === "string") ||
    !(entry["context"] === null || typeof entry["context"] === "string") ||
    !(entry["cause"] === null || typeof entry["cause"] === "string") ||
    !(entry["cause_confidence"] === null || entry["cause_confidence"] === "hypothesis" || entry["cause_confidence"] === "confirmed") ||
    !(entry["fix"] === null || typeof entry["fix"] === "string") ||
    ((persistedState === "FIXED_UNVERIFIED" || persistedState === "VERIFIED") && typeof entry["fix"] !== "string")
  ) {
    fail("ERROR_MEMORY_META_CORRUPT", `record ${record.id} has an invalid Error Memory V1 payload`, { record_id: record.id });
  }
  const clean = (value: string): string => redactCredentials(value);
  const verification = entry["verification"];
  if (verification !== null && (
    typeof verification !== "object" || Array.isArray(verification) ||
    typeof (verification as Record<string, unknown>)["command"] !== "string" ||
    typeof (verification as Record<string, unknown>)["result"] !== "string" ||
    !["unconfirmed", "passed"].includes(String((verification as Record<string, unknown>)["outcome"])) ||
    typeof (verification as Record<string, unknown>)["recorded_at"] !== "string"
  )) {
    fail("ERROR_MEMORY_META_CORRUPT", `record ${record.id} has invalid verification metadata`, { record_id: record.id });
  }
  const verificationData = verification as Record<string, unknown> | null;
  const evidenceBackedVerification = persistedState === "VERIFIED" && verificationData !== null &&
    verificationData["confirmation_method"] === "evidence_backed" &&
    verificationData["outcome"] === "passed" &&
    (verificationData["evidence_kind"] === "test_run" || verificationData["evidence_kind"] === "command_output") &&
    typeof verificationData["result"] === "string" && reportsPassingTests(verificationData["result"]);
  const legacyVerifiedState = persistedState === "VERIFIED" && !evidenceBackedVerification;
  return {
    ...(entry as unknown as ErrorMemoryEntry),
    state: legacyVerifiedState ? "FIXED_UNVERIFIED" : persistedState as ErrorMemoryEntry["state"],
    symptoms: (entry["symptoms"] as string[]).map(clean),
    error_code: entry["error_code"] === null ? null : clean(String(entry["error_code"])),
    context: entry["context"] === null ? null : clean(String(entry["context"])),
    technology: (entry["technology"] as string[]).map(clean),
    cause: entry["cause"] === null ? null : clean(String(entry["cause"])),
    fix: entry["fix"] === null ? null : clean(String(entry["fix"])),
    origin_reference: typeof entry["origin_reference"] === "string" ? clean(entry["origin_reference"]) : null,
    invariant_refs: (persistedInvariantRefs as string[]).map((id) => id.toUpperCase()),
    verification: verification === null ? null : {
      ...(verification as ErrorMemoryEntry["verification"]),
      command: clean((verification as ErrorMemoryEntry["verification"]).command),
      result: clean((verification as ErrorMemoryEntry["verification"]).result),
      outcome: evidenceBackedVerification ? "passed" : "unconfirmed",
      asserted_by: "caller",
      confirmation_method: evidenceBackedVerification ? "evidence_backed" : null,
    },
  };
}

function activeState(db: DatabaseSync, record: StoredRecord, entry: ErrorMemoryEntry): ErrorMemoryState {
  if (record.superseded_by !== null || record.status === "SUPERSEDED") return "SUPERSEDED";
  const lifecycle = readLifecycle(db, record.id).meta;
  if (lifecycle?.["lifecycle_status"] === "CONTESTED") return "CONTESTED";
  return entry.state;
}

function recordTitle(entry: ErrorMemoryEntry): string {
  return hardTruncate(`Error: ${entry.symptoms[0] ?? "observed failure"}`, 120);
}

function recordBody(entry: ErrorMemoryEntry): string {
  const sections = [
    `Symptoms: ${entry.symptoms.join("; ")}`,
    entry.error_code === null ? "" : `Error code: ${entry.error_code}`,
    entry.context === null ? "" : `Context: ${entry.context}`,
    entry.technology.length === 0 ? "" : `Technology: ${entry.technology.join(", ")}`,
    entry.cause === null ? "" : `Cause (${entry.cause_confidence}): ${entry.cause}`,
    entry.fix === null ? "" : `Fix: ${entry.fix}`,
    entry.verification === null ? "" : `Test: ${entry.verification.command}; result: ${entry.verification.result}`,
    entry.code_refs.length === 0 ? "" : `Code references: ${entry.code_refs.map((ref) => ref.symbol ? `${ref.path}#${ref.symbol}` : ref.path).join(", ")}`,
    entry.invariant_refs.length === 0 ? "" : `Engineering invariant references: ${entry.invariant_refs.join(", ")}`,
  ].filter(Boolean);
  return sections.join("\n");
}

function recordFields(entry: ErrorMemoryEntry, evidence?: string): { title: string; body: string; meta: Record<string, unknown>; status: string; evidence?: string } {
  const meta: Record<string, unknown> = { [NAMESPACE]: entry };
  return {
    title: recordTitle(entry),
    body: recordBody(entry),
    meta,
    status: "UNPROVEN",
    ...(evidence === undefined ? {} : { evidence }),
  };
}

function getMatchingRecords(db: DatabaseSync, project: string): StoredRecord[] {
  const hasMeta = db.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='record_meta'").get() !== undefined;
  const lifecycleJoin = hasMeta ? "LEFT JOIN record_meta m ON m.record_id=r.id" : "";
  const lifecycleWhere = hasMeta ? "AND (m.lifecycle_status IS NULL OR m.lifecycle_status='ACTIVE')" : "";
  const rows = db.prepare(
    `SELECT r.id FROM records r ${lifecycleJoin}
     WHERE r.project=? AND r.kind='failure' AND r.superseded_by IS NULL AND r.status<>'SUPERSEDED'
       ${lifecycleWhere}
       AND CASE WHEN json_valid(r.meta) THEN json_extract(r.meta, '$.error_memory.version') END = ?
     ORDER BY r.created_at DESC, r.rowid DESC`,
  ).all(project, VERSION) as Array<{ id: string }>;
  return rows.map((row) => getRecord(db, String(row.id))).filter((row): row is StoredRecord => row !== null);
}

function signature(entry: ErrorMemoryEntry): string {
  return JSON.stringify({
    error_code: entry.error_code?.toLowerCase() ?? null,
    symptoms: [...entry.symptoms].map((value) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()).sort(),
    technology: [...entry.technology].map((value) => value.toLowerCase()).sort(),
  });
}

function sameFix(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return left.toLowerCase().replace(/\s+/gu, " ").trim() === right.toLowerCase().replace(/\s+/gu, " ").trim();
}

function summary(db: DatabaseSync, record: StoredRecord, entry = entryFrom(record)): Record<string, unknown> {
  const lifecycle = readLifecycle(db, record.id);
  const invariantFields = currentInvariantFields(entry.invariant_refs);
  return {
    id: record.id,
    project: record.project,
    state: activeState(db, record, entry),
    record_status: errorRecordStatus(record),
    title: recordTitle(entry),
    created_at: record.created_at,
    updated_at: record.updated_at,
    source: record.source,
    error_memory: entry,
    ...invariantFields,
    lifecycle: {
      status: lifecycle.meta?.["lifecycle_status"] ?? null,
      provenance: lifecycle.provenance.map((row) => {
        const item = row as Record<string, unknown>;
        return { source_type: item["source_type"], verified_at: item["verified_at"], evidence_strength: item["evidence_strength"] };
      }),
      links: lifecycle.links.map((row) => {
        const item = row as Record<string, unknown>;
        return { from_id: item["from_id"], to_id: item["to_id"], relation: item["relation"] };
      }),
    },
  };
}

function currentInvariantFields(ids: readonly string[]): Record<string, unknown> {
  const authoritative = currentInvariantContext(ids);
  const currentIds = new Set(authoritative.map((item) => item.id));
  return {
    invariant_refs: [...ids],
    authoritative_invariants: authoritative,
    unresolved_invariant_refs: ids.filter((id) => !currentIds.has(id)),
  };
}

function errorRecordStatus(record: StoredRecord): string {
  if (record.status === "SUPERSEDED") return "SUPERSEDED";
  if (record.status === "BLOCKED") return "BLOCKED";
  return "UNPROVEN";
}

function normalizeWrite(input: ErrorMemoryWriteInput, now: Date, previous?: ErrorMemoryEntry): ErrorMemoryEntry {
  const entry = buildEntry(input, now, previous);
  if (entry.symptoms.length === 0) fail("ERROR_MEMORY_FIELD_INVALID", "symptoms must contain at least one item", { field: "symptoms" });
  return entry;
}

export function saveErrorMemory(db: DatabaseSync, input: ErrorMemoryWriteInput & { now?: Date }): Record<string, unknown> {
  const project = fieldText(input.project, "project", 200, true) as string;
  const entry = normalizeWrite(input, input.now ?? new Date());
  const signatureValue = signature(entry);
  const sameIssue = getMatchingRecords(db, project).filter((record) => signature(entryFrom(record)) === signatureValue);
  const duplicate = sameIssue.find((record) => sameFix(entryFrom(record).fix, entry.fix));
  if (duplicate !== undefined) {
    const duplicateEntry = entryFrom(duplicate);
    const unappliedInvariantRefs = entry.invariant_refs.filter((id) => !duplicateEntry.invariant_refs.includes(id));
    return {
      id: duplicate.id,
      state: activeState(db, duplicate, duplicateEntry),
      record_status: errorRecordStatus(duplicate),
      created: false,
      duplicate: true,
      duplicate_of: duplicate.id,
      confidence_promoted: false,
      ...currentInvariantFields(duplicateEntry.invariant_refs),
      ...(unappliedInvariantRefs.length === 0 ? {} : { unapplied_invariant_refs: unappliedInvariantRefs }),
    };
  }

  const fields = recordFields(entry);
  const saved = saveRecord(db, {
    ...fields,
    kind: "failure",
    project,
    status: fields.status,
    session_id: input.sessionId,
    source: "agent",
  });
  const conflicting = sameIssue.map((record) => ({ id: record.id, fix: entryFrom(record).fix, state: activeState(db, record, entryFrom(record)) }));
  for (const previous of sameIssue) {
    if (entryFrom(previous).fix !== null && entry.fix !== null && !sameFix(entryFrom(previous).fix, entry.fix)) {
      addLink(db, saved.record.id, previous.id, "CONTRADICTS" satisfies LinkRelation, "Error Memory V1: incompatible fixes for the same error signature", { now: input.now?.toISOString() });
    }
  }
  return {
    id: saved.record.id,
    state: entry.state,
    record_status: saved.record.status,
    created: !saved.deduplicated,
    duplicate: false,
    duplicate_of: null,
    conflicting_fixes: conflicting,
    confidence_promoted: false,
    ...currentInvariantFields(entry.invariant_refs),
  };
}

export function getErrorMemory(db: DatabaseSync, recordId: string): Record<string, unknown> {
  const id = fieldText(recordId, "record_id", 120, true) as string;
  const record = getRecord(db, id);
  if (record === null) fail("ERROR_MEMORY_RECORD_NOT_FOUND", `no Error Memory record ${id} exists`, { record_id: id });
  return summary(db, record);
}

export function searchErrorMemory(db: DatabaseSync, input: {
  query: string;
  project: string;
  scope?: "project" | "global" | "both";
  limit?: number;
  now?: Date;
}): Record<string, unknown> {
  const query = fieldText(input.query, "query", 300, true) as string;
  const project = fieldText(input.project, "project", 200, true) as string;
  const scope = input.scope ?? "project";
  if (scope !== "project" && scope !== "global" && scope !== "both") {
    fail("ERROR_MEMORY_SCOPE_INVALID", "scope must be project, global, or both", { scope });
  }
  if (scope === "both" && project.trim() === "") fail("SCOPE_PROJECT_REQUIRED", "scope=both requires a project");
  const limit = normalizeLimit(input.limit);
  const result = retrieve(db, {
    query,
    project,
    kind: "failure",
    scope,
    limit: 20,
    poolSize: 50,
    now: input.now?.toISOString(),
    metaEquals: { path: "$.error_memory.version", value: VERSION },
  });
  const terms = normalizeQuery(query).terms;
  // Retrieval's public hit list is capped by its context budget. Error Memory
  // needs to apply its low-signal filter before that cap, so use the already
  // ranked, thresholded, bounded candidate explanations instead of excerpts.
  const qualified = result.diagnostics.explanations.filter((candidate) => candidate.kept).map((candidate) => {
    const record = getRecord(db, candidate.id);
    if (record === null) return null;
    const entry = entryFrom(record);
    const fields = new Map<string, string>([
      ["symptoms", entry.symptoms.join(" ")], ["error_code", entry.error_code ?? ""],
      ["context", entry.context ?? ""], ["technology", entry.technology.join(" ")],
      ["cause", entry.cause ?? ""], ["fix", entry.fix ?? ""],
      ["tests", entry.verification ? `${entry.verification.command} ${entry.verification.result}` : ""],
      ["code_refs", entry.code_refs.map((ref) => `${ref.path} ${ref.symbol ?? ""}`).join(" ")],
      ["invariant_refs", entry.invariant_refs.join(" ")],
    ]);
    const matchedTerms = terms.filter((term) =>
      !LOW_SIGNAL_SEARCH_TERMS.has(term) && [...fields.values()].some((value) => containsToken(value, term)));
    if (matchedTerms.length === 0) return null;
    const matchedFields = [...fields]
      .filter(([, value]) => matchedTerms.some((term) => containsToken(value, term)))
      .map(([name]) => name);
    return { candidate, record, entry, fields, matchedTerms, matchedFields };
  }).filter((row): row is NonNullable<typeof row> => row !== null);
  const rows = qualified.slice(0, limit).map(({ candidate, record, entry, matchedTerms, matchedFields }) => {
    return {
      id: record.id,
      project: record.project,
      state: activeState(db, record, entry),
      record_status: errorRecordStatus(record),
      title: recordTitle(entry),
      created_at: record.created_at,
      updated_at: record.updated_at,
      symptoms: entry.symptoms,
      error_code: entry.error_code,
      technology: entry.technology,
      cause: entry.cause,
      cause_confidence: entry.cause_confidence,
      fix: entry.fix,
      verification: entry.verification,
      code_refs: entry.code_refs,
      ...currentInvariantFields(entry.invariant_refs),
      score: candidate.score,
      freshness: candidate.freshness,
      source_scope: record.project === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT",
      why_matched: { engine: "FTS5 + Ranking V3", fields: matchedFields, terms: matchedTerms, body_match: candidate.match },
      contradictory_records: readLifecycle(db, record.id).links
        .filter((link) => (link as { relation?: string }).relation === "CONTRADICTS")
        .map((link) => {
          const row = link as { from_id: string; to_id: string };
          return row.from_id === record.id ? row.to_id : row.from_id;
        }),
    };
  }).filter((row): row is NonNullable<typeof row> => row !== null);
  return {
    scope,
    results: rows,
    limits: { requested: limit, returned: rows.length, maximum: 20, candidate_pool: result.diagnostics.pool_size },
    retrieval: {
      candidate_count: result.diagnostics.candidate_count,
      truncated: result.diagnostics.candidate_count >= result.diagnostics.pool_size || qualified.length > limit,
    },
    limitations: ["Matches are lexical/ranking-based examples, not proof that a fix applies to the current incident.", "Verification commands and outcomes are caller-reported; BBDB does not execute or attest to them."],
  };
}

function patchFromCurrent(current: ErrorMemoryEntry, input: ErrorMemoryPatchInput, now: Date): ErrorMemoryEntry {
  return normalizeWrite({ ...input, project: "unused" }, now, current);
}

function supersedeWithEntry(db: DatabaseSync, target: StoredRecord, entry: ErrorMemoryEntry, evidence?: string): Record<string, unknown> {
  const fields = recordFields(entry, evidence);
  const result = supersedeRecord(db, {
    recordId: target.id,
    title: fields.title,
    body: fields.body,
    kind: "failure",
    project: target.project,
    status: fields.status,
    evidence: fields.evidence,
    meta: fields.meta,
  });
  return {
    id: result.record.id,
    state: entry.state,
    record_status: errorRecordStatus(result.record),
    superseded: target.id,
    changed: result.changed,
    ...currentInvariantFields(entry.invariant_refs),
  };
}

export function updateErrorMemory(db: DatabaseSync, input: ErrorMemoryPatchInput & { now?: Date }): Record<string, unknown> {
  const current = getRecord(db, input.recordId);
  if (current === null) fail("ERROR_MEMORY_RECORD_NOT_FOUND", `no Error Memory record ${input.recordId} exists`, { record_id: input.recordId });
  const oldEntry = entryFrom(current);
  const oldState = activeState(db, current, oldEntry);
  if (oldState === "CONTESTED" || oldState === "SUPERSEDED") {
    fail("ERROR_MEMORY_TRANSITION_INVALID", `cannot update a ${oldState} entry; contest it or create an explicit replacement`, { state: oldState });
  }
  if (oldState === "VERIFIED") {
    fail("ERROR_MEMORY_TRANSITION_INVALID", "a verified entry cannot be edited in place; supersede it with a new FIXED_UNVERIFIED entry and fresh test evidence", { state: oldState });
  }
  if (input.state === "VERIFIED") fail("ERROR_MEMORY_TRANSITION_INVALID", "use operation=confirm to verify a fix with evidence");
  const requestedState = input.state === undefined ? oldEntry.state : stateValue(input.state, oldEntry.state);
  const allowedTransitions: Readonly<Record<ErrorMemoryEntry["state"], readonly string[]>> = {
    OBSERVED: ["OBSERVED", "HYPOTHESIS", "FIXED_UNVERIFIED"],
    HYPOTHESIS: ["HYPOTHESIS", "FIXED_UNVERIFIED"],
    FIXED_UNVERIFIED: ["FIXED_UNVERIFIED"],
    VERIFIED: [],
  };
  if (!allowedTransitions[oldEntry.state].includes(requestedState)) {
    fail("ERROR_MEMORY_TRANSITION_INVALID", `cannot transition ${oldState} to ${requestedState}`, { from: oldState, to: requestedState });
  }
  const entry = patchFromCurrent(oldEntry, input, input.now ?? new Date());
  return supersedeWithEntry(db, current, entry);
}

export function confirmErrorMemory(db: DatabaseSync, input: ErrorMemoryPatchInput & {
  testCommand: unknown;
  testResult: unknown;
  evidence: unknown;
  evidenceKind: unknown;
  now?: Date;
}): Record<string, unknown> {
  const current = getRecord(db, input.recordId);
  if (current === null) fail("ERROR_MEMORY_RECORD_NOT_FOUND", `no Error Memory record ${input.recordId} exists`, { record_id: input.recordId });
  const oldEntry = entryFrom(current);
  const oldState = activeState(db, current, oldEntry);
  if (oldState !== "FIXED_UNVERIFIED") fail("ERROR_MEMORY_TRANSITION_INVALID", `only FIXED_UNVERIFIED entries can be confirmed; current state is ${oldState}`, { state: oldState });
  const evidence = fieldText(input.evidence, "evidence", 2000, true) as string;
  const evidenceKind = fieldText(input.evidenceKind, "evidence_kind", 40, true) as string;
  if (!(ALLOWED_EVIDENCE_KINDS as readonly string[]).includes(evidenceKind) || (evidenceKind !== "test_run" && evidenceKind !== "command_output")) {
    fail("ERROR_MEMORY_VERIFICATION_REQUIRED", "confirmation requires evidence_kind=test_run or command_output", { evidence_kind: evidenceKind });
  }
  const testCommand = fieldText(input.testCommand, "test_command", 500, true) as string;
  const testResult = fieldText(input.testResult, "test_result", 1000, true) as string;
  if (!reportsPassingTests(testResult) || !reportsPassingTests(evidence) || !evidenceContainsExactResult(evidence, testResult)) {
    fail("ERROR_MEMORY_VERIFICATION_REQUIRED", "confirm requires the passing test_result to appear in evidence from a passing test_run or command_output");
  }
  const entry = normalizeWrite({
    ...input,
    project: current.project,
    state: "FIXED_UNVERIFIED",
    testCommand,
    testResult,
    causeConfidence: oldEntry.cause_confidence,
    evidence,
    evidenceKind,
  }, input.now ?? new Date(), oldEntry);
  if (entry.verification === null) {
    fail("ERROR_MEMORY_VERIFICATION_REQUIRED", "confirm could not persist the supplied test evidence");
  }
  entry.state = "VERIFIED";
  entry.verification = { ...entry.verification, outcome: "passed", confirmation_method: "evidence_backed" };
  return {
    ...supersedeWithEntry(db, current, entry, evidence),
    verification_asserted_by: "caller",
    system_executed_test: false,
    proof_promoted: false,
    verification_evidence_attached: true,
  };
}

export function contestErrorMemory(db: DatabaseSync, input: {
  recordId: string;
  reason: string;
  relatedRecordId?: string;
}): Record<string, unknown> {
  const current = getRecord(db, input.recordId);
  if (current === null) fail("ERROR_MEMORY_RECORD_NOT_FOUND", `no Error Memory record ${input.recordId} exists`, { record_id: input.recordId });
  const entry = entryFrom(current);
  const previousState = activeState(db, current, entry);
  if (previousState === "SUPERSEDED") fail("ERROR_MEMORY_TRANSITION_INVALID", "a superseded entry is historical and cannot be contested", { state: previousState });
  const result = retractRecord(db, {
    recordId: current.id,
    reason: fieldText(input.reason, "reason", 2000, true) as string,
    sourceType: "user",
    relatedRecordId: input.relatedRecordId,
  });
  return { id: current.id, state: "CONTESTED", previous_state: previousState, record_status: errorRecordStatus(current), lifecycle_status: result.lifecycle_status, changed: result.changed };
}

export function supersedeErrorMemory(db: DatabaseSync, input: ErrorMemoryPatchInput & { now?: Date }): Record<string, unknown> {
  const current = getRecord(db, input.recordId);
  if (current === null) fail("ERROR_MEMORY_RECORD_NOT_FOUND", `no Error Memory record ${input.recordId} exists`, { record_id: input.recordId });
  entryFrom(current);
  if (input.state === "VERIFIED") {
    fail("ERROR_MEMORY_TRANSITION_INVALID", "Error Memory cannot set VERIFIED directly; use confirm with a passing test result and matching evidence");
  }
  const evidence = input.evidence === undefined ? undefined : fieldText(input.evidence, "evidence", 2000, true) as string;
  const entry = normalizeWrite({ ...input, project: current.project, ...(evidence === undefined ? {} : { evidence }) }, input.now ?? new Date());
  return supersedeWithEntry(db, current, entry, evidence);
}

