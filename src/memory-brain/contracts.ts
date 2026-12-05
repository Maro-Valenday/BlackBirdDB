import type { RecordKind, StoredRecord } from "../core/records.ts";

export const MEMORY_BRAIN_API_VERSION = "memory-brain.v1" as const;
export type MemoryBrainLifecycle = "created" | "running" | "stopped" | "failed";
export type MemorySource = "user" | "codex" | "opencode" | "bae" | "local_model" | "tool" | "experience" | "file" | "test" | "system";
export type MemoryClassification = "explicit_remember" | "preference" | "architecture_decision" | "technical_fact" | "experiment_result" | "unfinished_task" | "temporary_observation" | "noise" | "duplicate" | "conflict" | "unverified";
export type CandidateDisposition = "KEEP" | "MERGE" | "REJECT" | "REVIEW";
export type MemoryLayer = "stable" | "dynamic" | "relevant";

export interface MemoryIdentity {
  readonly project: string;
  readonly root: string;
  readonly session: string;
}

export interface MemoryBrainHealth {
  readonly lifecycle: MemoryBrainLifecycle;
  readonly storage_available: boolean;
  readonly experience_available: boolean;
}

export interface MemoryEvidence {
  readonly reference?: string;
  readonly text?: string;
  readonly kind?: "command_output" | "test_run" | "file_read" | "api_response" | "user_statement";
  readonly source: MemorySource;
}

export interface MemoryEvent {
  readonly text: string;
  readonly title?: string;
  readonly kind?: RecordKind;
  readonly source: MemorySource;
  readonly evidence?: MemoryEvidence;
  readonly project?: string;
  readonly root?: string;
  readonly session?: string;
  readonly revision?: string;
  readonly observedAt?: string;
  readonly explicitRemember?: boolean;
  readonly metadata?: Record<string, unknown>;
}

/** Sources that are allowed to submit a host acquisition envelope. */
export const MEMORY_ACQUISITION_SOURCES = [
  "user", "codex", "opencode", "bae", "local_model", "tool", "experience", "file", "test", "system",
] as const satisfies readonly MemorySource[];

export type MemoryAcquisitionStatus = "FILTERED" | "ACQUIRED" | "FAILED" | "QUARANTINED";
export type MemoryAcquisitionOrigin = "host" | "experience" | "memory" | "bae";

/** A bounded JSON value carried by a trusted host adapter. */
export type MemoryAcquisitionPayloadValue =
  | string
  | number
  | boolean
  | null
  | readonly MemoryAcquisitionPayloadValue[]
  | { readonly [key: string]: MemoryAcquisitionPayloadValue };

export interface MemoryAcquisitionEvidenceMetadata {
  readonly references?: readonly string[];
  readonly kind?: MemoryEvidence["kind"];
  readonly source?: MemorySource;
  readonly summary?: string;
}

/** Runtime identity supplied by the host adapter, never by the model payload. */
export interface MemoryAcquisitionTrustedMetadata {
  readonly project: string;
  readonly root: string;
  readonly session: string;
  readonly adapter: string;
}

/**
 * The single cross-host acquisition envelope for memory-brain.v1.
 *
 * The snake_case names are deliberate: this object crosses Codex, OpenCode,
 * BAE and background-worker boundaries. `payload` is agent data; `trusted` is
 * adapter-owned runtime metadata and must not be copied from that payload.
 */
export interface MemoryAcquisitionEvent {
  readonly api_version: typeof MEMORY_BRAIN_API_VERSION;
  readonly event_id: string;
  readonly event_type: string;
  readonly source: MemorySource;
  readonly source_version: string;
  readonly trusted: MemoryAcquisitionTrustedMetadata;
  readonly timestamp: string;
  readonly payload_type: string;
  readonly payload: { readonly [key: string]: MemoryAcquisitionPayloadValue };
  readonly evidence_metadata?: MemoryAcquisitionEvidenceMetadata;
  readonly correlation_id: string;
  readonly causation_id?: string | null;
  readonly origin_brain: MemoryAcquisitionOrigin;
  readonly consumer: string;
  readonly idempotency_key: string;
}

export interface MemoryCandidate {
  readonly id: string;
  readonly apiVersion: typeof MEMORY_BRAIN_API_VERSION;
  readonly identity: MemoryIdentity;
  readonly title: string;
  readonly claim: string;
  readonly kind: RecordKind;
  readonly classification: MemoryClassification;
  readonly disposition: CandidateDisposition;
  readonly status: "UNPROVEN";
  readonly evidence: MemoryEvidence | null;
  readonly duplicateOf?: string;
  readonly conflictWith?: readonly string[];
  readonly createdAt: string;
}

export interface AcquisitionResult {
  readonly candidate: MemoryCandidate | null;
  readonly candidateStored: boolean;
  readonly canonical: StoredRecord | null;
  readonly disposition: CandidateDisposition;
  readonly reason: string;
}

export interface MemoryRetrievalRequest {
  readonly identity: MemoryIdentity;
  readonly query: string;
  readonly layer?: MemoryLayer;
  readonly maxRecords?: number;
  readonly maxChars?: number;
  readonly maxTokens?: number;
  readonly includeGlobal?: boolean;
  readonly includeHistory?: boolean;
}

export interface MemoryDeliveryDecision {
  readonly apiVersion: typeof MEMORY_BRAIN_API_VERSION;
  readonly identity: MemoryIdentity;
  readonly layers: readonly MemoryLayer[];
  readonly query: string;
  readonly scope: "project" | "both";
  readonly maxRecords: number;
  readonly maxChars: number;
  readonly shouldRetrieve: boolean;
  readonly reason: string;
}

export interface MemoryDeliveryResult {
  readonly decision: MemoryDeliveryDecision;
  readonly context: string;
  readonly records: readonly StoredRecord[];
  readonly includedIds: readonly string[];
  readonly diagnostics: readonly string[];
}

export interface ConsolidationReport {
  readonly scanned: number;
  readonly duplicates: readonly { recordId: string; duplicateOf: string }[];
  readonly conflicts: readonly { recordId: string; conflictWith: readonly string[] }[];
  readonly stale: readonly string[];
  readonly preservedEvidence: boolean;
}

export interface ExperienceObservation {
  readonly apiVersion: typeof MEMORY_BRAIN_API_VERSION;
  readonly identity: MemoryIdentity;
  readonly text: string;
  readonly outcome?: "success" | "failure" | "mixed" | "unknown";
  readonly evidenceRefs?: readonly string[];
  readonly source: "experience";
}

export interface ExperienceOutcome {
  readonly apiVersion: typeof MEMORY_BRAIN_API_VERSION;
  readonly identity: MemoryIdentity;
  readonly text: string;
  readonly outcome: "success" | "failure" | "mixed" | "unknown";
  readonly evidenceRefs?: readonly string[];
  readonly source: "experience";
}
