import { createHash } from "node:crypto";

/** Evidence state is advisory metadata; it never changes a record status. */
export const EVIDENCE_FRESHNESS_STATES = ["CURRENT", "STALE", "UNVERIFIED", "CONTRADICTED"] as const;
export type EvidenceFreshnessState = (typeof EVIDENCE_FRESHNESS_STATES)[number];

const MAX_CANONICAL_BYTES = 1_048_576;
const MAX_DEPTH = 24;

function canonical(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) return "[depth-limit]";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value.slice(0, MAX_CANONICAL_BYTES));
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(`${value}n`);
  if (value instanceof Uint8Array) return JSON.stringify(Buffer.from(value).toString("base64"));
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item, depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

/** Deterministic SHA-256 fingerprint for source/evidence content. */
export function fingerprintEvidence(value: unknown): string {
  const serialized = canonical(value);
  const bounded = Buffer.byteLength(serialized, "utf8") > MAX_CANONICAL_BYTES
    ? serialized.slice(0, MAX_CANONICAL_BYTES)
    : serialized;
  return createHash("sha256").update(bounded, "utf8").digest("hex");
}

export interface EvidenceComparisonInput {
  expectedHash?: string | null;
  currentEvidence?: unknown;
  /** Explicit independent proof that the claim is false. */
  contradiction?: boolean;
}

export interface EvidenceComparison {
  state: EvidenceFreshnessState;
  expectedHash: string | null;
  observedHash: string | null;
  sourceChanged: boolean;
  reason: "explicit_contradiction" | "missing_fingerprint" | "hash_match" | "hash_changed";
}

/**
 * Compare a stored evidence hash with the current source. A changed source only
 * requests review; it is not evidence that the fact is false.
 */
export function compareEvidence(input: EvidenceComparisonInput = {}): EvidenceComparison {
  const expectedHash = typeof input.expectedHash === "string" && input.expectedHash.trim() !== ""
    ? input.expectedHash.trim().toLowerCase()
    : null;
  if (input.contradiction === true) {
    return { state: "CONTRADICTED", expectedHash, observedHash: null, sourceChanged: false, reason: "explicit_contradiction" };
  }
  if (expectedHash === null || input.currentEvidence === undefined || input.currentEvidence === null) {
    return { state: "UNVERIFIED", expectedHash, observedHash: null, sourceChanged: false, reason: "missing_fingerprint" };
  }
  const observedHash = fingerprintEvidence(input.currentEvidence);
  if (observedHash === expectedHash) {
    return { state: "CURRENT", expectedHash, observedHash, sourceChanged: false, reason: "hash_match" };
  }
  return { state: "STALE", expectedHash, observedHash, sourceChanged: true, reason: "hash_changed" };
}

export interface EvidenceClaim {
  id: string;
  claimKey: string;
  value: unknown;
  status?: string;
  evidenceHash?: string | null;
}

export interface EvidenceConflict {
  claimKey: string;
  claimIds: string[];
  valueHashes: string[];
  resolution: "UNRESOLVED";
}

export interface ConflictFirstReport {
  conflicts: EvidenceConflict[];
  claimsConsidered: number;
  excludedSuperseded: number;
}

/** Group conflicting current claims without selecting an authoritative winner. */
export function buildConflictFirstReport(claims: readonly EvidenceClaim[]): ConflictFirstReport {
  const groups = new Map<string, EvidenceClaim[]>();
  let excludedSuperseded = 0;
  for (const claim of claims) {
    if (claim.status === "SUPERSEDED") {
      excludedSuperseded += 1;
      continue;
    }
    const key = claim.claimKey.trim();
    if (key === "") continue;
    const bucket = groups.get(key) ?? [];
    bucket.push(claim);
    groups.set(key, bucket);
  }
  const conflicts: EvidenceConflict[] = [];
  for (const [claimKey, bucket] of groups) {
    const byHash = new Map<string, string[]>();
    for (const claim of bucket) {
      const valueHash = claim.evidenceHash?.trim().toLowerCase() || fingerprintEvidence(claim.value);
      const ids = byHash.get(valueHash) ?? [];
      ids.push(claim.id);
      byHash.set(valueHash, ids);
    }
    if (byHash.size > 1) {
      conflicts.push({ claimKey, claimIds: bucket.map((claim) => claim.id), valueHashes: [...byHash.keys()].sort(), resolution: "UNRESOLVED" });
    }
  }
  conflicts.sort((left, right) => left.claimKey.localeCompare(right.claimKey));
  return { conflicts, claimsConsidered: claims.length - excludedSuperseded, excludedSuperseded };
}
