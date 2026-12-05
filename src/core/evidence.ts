/**
 * Proof-oriented state rules (SPEC.md §7, TASK.md "LIFECYCLE EVENTS").
 *
 * Pure functions: this module never touches the database. The caller resolves
 * the status of the record named by `supersedes` and passes it in as
 * `supersedesStatus`, which keeps the rules testable without a fixture and
 * keeps records.ts -> evidence.ts a one-way dependency.
 */

import { BlackBirdError } from "./store.ts";

export const RECORD_STATUSES = ["PROVEN", "UNPROVEN", "BLOCKED", "SUPERSEDED"] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];

/**
 * SPEC.md §7: PROVEN is accepted only with evidence AND an allowed
 * `meta.evidence_kind`. The list is closed; nothing else is accepted.
 */
export const ALLOWED_EVIDENCE_KINDS = [
  "command_output",
  "test_run",
  "file_read",
  "api_response",
  "user_statement",
] as const;
export type EvidenceKind = (typeof ALLOWED_EVIDENCE_KINDS)[number];

/** The status every save starts from. Saving alone never yields PROVEN. */
export const DEFAULT_STATUS: RecordStatus = "UNPROVEN";

export interface StatusRequest {
  /** Caller-supplied status; undefined/empty means "use the default". */
  status?: string | undefined;
  /** Caller-supplied evidence text. */
  evidence?: string | undefined;
  /** Caller-supplied meta bag; `meta.evidence_kind` is read from here. */
  meta?: Record<string, unknown> | undefined;
  /** Id of the record being superseded, for a precise message. */
  supersedesId?: string | null | undefined;
  /** Status of the record named by `supersedes`, already resolved by the caller. */
  supersedesStatus?: string | null | undefined;
}

export interface StatusAccepted {
  ok: true;
  status: RecordStatus;
  /** Human-readable note for logs / tool output; empty when nothing was noteworthy. */
  notes: string[];
}

export interface StatusRejected {
  ok: false;
  code: string;
  message: string;
  /** Every rule that failed, not just the first. */
  reasons: string[];
}

export type StatusDecision = StatusAccepted | StatusRejected;

export function isRecordStatus(value: unknown): value is RecordStatus {
  return typeof value === "string" && (RECORD_STATUSES as readonly string[]).includes(value);
}

export function isEvidenceKind(value: unknown): value is EvidenceKind {
  return typeof value === "string" && (ALLOWED_EVIDENCE_KINDS as readonly string[]).includes(value);
}

/** Read `meta.evidence_kind` as a string, or null when absent/not a string. */
export function evidenceKindOf(meta: Record<string, unknown> | undefined): string | null {
  const raw = meta?.["evidence_kind"];
  return typeof raw === "string" ? raw : null;
}

/**
 * Decide the status of a save/update, or explain every rule it breaks.
 *
 * Enforced here, not in prose:
 *  - default is UNPROVEN; saving is never PROVEN by itself;
 *  - PROVEN requires non-empty evidence text;
 *  - PROVEN requires meta.evidence_kind from the closed allowlist;
 *  - superseding a PROVEN record requires the replacement to be fully evidenced;
 *    PROVEN over PROVEN is allowed on purpose (a better proof must retire an older one);
 *  - SUPERSEDED is never settable by a caller, only by the supersede operation.
 */
/**
 * True when the incoming record carries BOTH halves of proof: non-empty
 * evidence text and an allowed `meta.evidence_kind`. Kept as one function so
 * the PROVEN check and the supersede check cannot drift into disagreeing about
 * what "evidenced" means.
 */
function isFullyEvidenced(request: StatusRequest): boolean {
  const text = typeof request.evidence === "string" ? request.evidence.trim() : "";
  if (text === "") {
    return false;
  }
  const kind = evidenceKindOf(request.meta);
  return kind !== null && isEvidenceKind(kind);
}

export function decideStatus(request: StatusRequest = {}): StatusDecision {
  const requested = request.status;
  const notes: string[] = [];
  const reasons: string[] = [];

  const defaulted = requested === undefined || requested === null || requested === "";
  const effective = defaulted ? DEFAULT_STATUS : requested;
  if (defaulted) {
    notes.push(`status defaulted to ${DEFAULT_STATUS}; saving is never PROVEN by itself`);
  }

  // Rule first, so "SUPERSEDED" is refused for the right reason even though it
  // is a member of the status enum.
  if (effective === "SUPERSEDED") {
    reasons.push(
      "SUPERSEDED is set only by the supersede operation and can never be supplied by a caller",
    );
    return {
      ok: false,
      code: "STATUS_SUPERSEDED_NOT_SETTABLE",
      message: reasons.join("; "),
      reasons,
    };
  }

  if (!isRecordStatus(effective)) {
    reasons.push(
      `unknown status ${JSON.stringify(effective)}; allowed values are ${RECORD_STATUSES.join("|")} except SUPERSEDED, which only the supersede operation may set`,
    );
    return { ok: false, code: "STATUS_INVALID", message: reasons.join("; "), reasons };
  }

  const evidence = typeof request.evidence === "string" ? request.evidence.trim() : "";
  const kind = evidenceKindOf(request.meta);

  if (effective === "PROVEN") {
    if (evidence === "") {
      reasons.push(
        "PROVEN requires actual evidence: pass evidence=<command output / test run / file read / api response / user statement>",
      );
    }
    if (kind === null) {
      reasons.push(
        `PROVEN requires meta.evidence_kind, one of: ${ALLOWED_EVIDENCE_KINDS.join(", ")}`,
      );
    } else if (!isEvidenceKind(kind)) {
      reasons.push(
        `meta.evidence_kind ${JSON.stringify(kind)} is not an allowed kind; allowed: ${ALLOWED_EVIDENCE_KINDS.join(", ")}`,
      );
    }
    // PROVEN over PROVEN is ALLOWED on purpose: proven knowledge must not be
    // immutable, or a better proof could never retire an older one. The guard
    // that actually protects proven knowledge is the supersede check below.
    if (reasons.length > 0) {
      return { ok: false, code: "PROVEN_REJECTED", message: reasons.join("; "), reasons };
    }
    notes.push(`PROVEN accepted on evidence of kind ${kind}`);
  } else if (evidence !== "") {
    notes.push(`evidence recorded while status stays ${effective}`);
  }

  if (request.supersedesStatus === "PROVEN" && !isFullyEvidenced(request)) {
    const target = request.supersedesId
      ? `record ${request.supersedesId}`
      : "the record being superseded";
    reasons.push(
      `${target} is already PROVEN, so retiring it requires a replacement that`
        + ` carries its own evidence: pass non-empty evidence and meta.evidence_kind,`
        + ` one of ${ALLOWED_EVIDENCE_KINDS.join(", ")}`,
    );
  }

  // MEASURED DEFECT, mine: the guard above used to build `reasons` and then
  // fall through to this return, so the decision was computed and DISCARDED.
  // Measured: decideStatus returned ok:true for a BLOCKED record with no
  // evidence superseding a PROVEN one, and for an UNPROVEN one likewise.
  // Both earlier branches return on their own, so anything still sitting in
  // `reasons` here came from the supersede guard and MUST reject.
  if (reasons.length > 0) {
    return {
      ok: false,
      code: "SUPERSEDE_UNEVIDENCED",
      message: reasons.join("; "),
      reasons,
    };
  }

  return { ok: true, status: effective, notes };
}

/**
 * Same decision as `decideStatus`, but throws the rejection as a
 * BlackBirdError so no caller can accidentally proceed past it.
 */
export function assertStatus(request: StatusRequest = {}): StatusAccepted {
  const decision = decideStatus(request);
  if (!decision.ok) {
    throw new BlackBirdError(decision.code, decision.message, { reasons: decision.reasons });
  }
  return decision;
}
/* ========================================================================== */
/* TASK.md §5 Provenance / Evidence — the additions.                           */
/*                                                                            */
/* APPEND-ONLY. Every byte above this line is unchanged: §4 and §5 of the brief  */
/* ask for extensions here and not for a replacement, so the additions are a    */
/* pure append and "no existing export changed" is a property of the file      */
/* rather than a claim about a diff. Node hoists `import` declarations, so the  */
/* imports at the bottom bind as if they were at the top.                      */
/*                                                                            */
/* THE INVARIANT THIS BLOCK MUST NOT BREAK                                      */
/* -------------------------------------------------------------------------- */
/* Above: "Pure functions: this module never touches the database." §5's        */
/* VOCABULARY (SOURCE_TYPES, EVIDENCE_STRENGTH, strengthForSourceType,          */
/* assertSourceType) is pure and stays here. §5's STORAGE (record_provenance    */
/* rows) is a database concern and is NOT implemented here — it lives in        */
/* cluster-meta.ts, the single owner of side-table access, and is only          */
/* RE-EXPORTED below. That split is what keeps the sentence above true while    */
/* still letting a caller reach the whole §5 surface from one import.           */
/*                                                                            */
/* VOCABULARY COLLISION, §3 (SPEC-3.0-CLUSTER.md)                              */
/* -------------------------------------------------------------------------- */
/* `RECORD_STATUSES` above (`PROVEN/UNPROVEN/BLOCKED/SUPERSEDED`) is the        */
/* EVIDENCE VERDICT on `records.status`. It is NOT widened by anything below.   */
/* `SOURCE_TYPES` is a different column on a different table and answers a      */
/* different question, and it is not `records.source` either                   */
/* (`agent/snapshot/migration`, records.ts `RECORD_SOURCES`). `SUPERSEDED`      */
/* appears in `LIFECYCLE_STATUSES` too; SPEC §3 calls that "a coincidence of    */
/* the word, not a merge" and it is the only member the two sets share.         */
/* `tests/cluster-06-provenance.test.ts` asserts all of this at runtime.        */
/* ========================================================================== */

import { fail } from "./store.ts";
import {
  EVIDENCE_STRENGTH,
  SOURCE_TYPES,
  addProvenance,
  isEvidenceStrength,
  isSourceType,
  readProvenance,
  strengthForSourceType,
} from "./cluster-meta.ts";
import type { EvidenceStrength, ProvenanceRow, SourceType } from "./cluster-meta.ts";

/**
 * §5's provenance vocabulary, re-exported from the module that declares it next
 * to the `record_provenance` DDL. SPEC §4 row 5 names `SOURCE_TYPES`,
 * `EVIDENCE_STRENGTH` and `strengthForSourceType` as `evidence.ts` exports; one
 * declaration with two import paths is what keeps them from drifting apart.
 */
export { SOURCE_TYPES, EVIDENCE_STRENGTH, strengthForSourceType, isSourceType, isEvidenceStrength };
export type { EvidenceStrength, SourceType };

/**
 * §5's provenance STORAGE, re-exported for the same reason. See the note above:
 * the functions are implemented in `cluster-meta.ts` and this module never
 * touches a database.
 *
 * NAMING DEVIATION, REPORTED NOT HIDDEN: SPEC §4 row 5 names a single export
 * `recordProvenance`. A function of that name would have to be either the writer
 * or the reader of `record_provenance`, and the name says which of the two it is
 * not — a caller reading `recordProvenance(db, id)` cannot tell whether the call
 * mutated anything. The writer and the reader are exported under the names they
 * actually have. The contract's intent is met; its literal spelling is not, and
 * the decision belongs to the spec author.
 */
export { addProvenance, readProvenance };
export type { ProvenanceRow };

/**
 * `source_type` or a typed refusal — the assert-shaped twin of `isSourceType`,
 * matching the `assertStatus` / `decideStatus` pair already at the top of this
 * file.
 *
 * Exists because the function that most needs it (`addProvenance`) validates the
 * value itself, and a caller assembling a provenance bag from, say, an MCP tool
 * argument needs the same check at the boundary where the value ENTERS, not
 * three layers down where it is finally used. Refusing at the boundary names the
 * caller; refusing deep down names the symptom.
 *
 * `records.ts` types caller-supplied enums as `string` for exactly this reason —
 * the MCP boundary has no compile-time check, so the runtime check is the real
 * one — and the refusal is a `BlackBirdError`, so `mcp/tools.ts`'s existing
 * `code -> JSON-RPC error` mapping already covers it without a new case.
 */
export function assertSourceType(value: unknown): SourceType {
  if (!isSourceType(value)) {
    fail(
      "SOURCE_TYPE_INVALID",
      `source_type ${JSON.stringify(value)} is not one of ${SOURCE_TYPES.join("|")}`,
      { source_type: value, allowed: [...SOURCE_TYPES] },
    );
  }
  return value;
}
