import { REDACTED, redactCredentials } from "./telemetry.ts";

export const RUNTIME_PROVENANCE_VERSION = "1" as const;
export const RUNTIME_PROVENANCE_PREFIX = "bbdb:provenance:v1:";

export const RUNTIME_ORIGIN_KINDS = [
  "CODEX_HOOK", "MCP", "BAE", "AI_PANIC", "CLI", "UI", "TEST_HARNESS", "MAINTENANCE", "UNKNOWN",
] as const;
export type RuntimeOriginKind = (typeof RUNTIME_ORIGIN_KINDS)[number];

export const RUNTIME_ENVIRONMENT_CLASSES = ["TEST", "LIVE_CANARY", "RUNTIME", "MAINTENANCE", "UNKNOWN"] as const;
export type RuntimeEnvironmentClass = (typeof RUNTIME_ENVIRONMENT_CLASSES)[number];

export const RUNTIME_ATTESTATION_LEVELS = ["HARNESS_BOUND", "PROCESS_BOUND", "HOST_REPORTED", "OPERATOR_CORROBORATED", "UNKNOWN"] as const;
export type RuntimeAttestationLevel = (typeof RUNTIME_ATTESTATION_LEVELS)[number];

export const RUNTIME_PROVENANCE_DIAGNOSTICS = [
  "PROVENANCE_MISSING", "HOST_INPUT_MISMATCH", "UNKNOWN_PROCESS_IDENTITY", "TEST_DB_ISOLATION_CONFIRMED",
  "CANARY_RUN_CONFIRMED", "CODEX_HOOK_HOST_CONFIRMED", "DIRECT_ENTRYPOINT_ONLY", "HOOK_NOT_TRUSTED",
  "HOOK_CONFIG_NOT_ACTIVE", "DB_IDENTITY_MISMATCH", "UNCLASSIFIED_SOURCE", "ATTESTATION_INSUFFICIENT",
] as const;
export type RuntimeProvenanceDiagnostic = (typeof RUNTIME_PROVENANCE_DIAGNOSTICS)[number];

export interface RuntimeProvenanceEnvelope {
  version: typeof RUNTIME_PROVENANCE_VERSION;
  origin_kind: RuntimeOriginKind;
  environment_class: RuntimeEnvironmentClass;
  attestation_level: RuntimeAttestationLevel;
  attestation_method: string | null;
  attestation_reference: string | null;
  run_id: string | null;
  session_id: string | null;
  turn_id: string | null;
  tool_use_id: string | null;
  process_id: string | null;
  parent_process_id: string | null;
  workspace_id: string | null;
  project_id: string | null;
  canonical_root: string | null;
  database_identity: string | null;
  database_role: string | null;
  source_event_id: string;
  captured_at: string;
  diagnostics: RuntimeProvenanceDiagnostic[];
}

export type RuntimeProvenanceInput = Partial<Omit<RuntimeProvenanceEnvelope, "version" | "source_event_id" | "captured_at" | "diagnostics">> & {
  version?: typeof RUNTIME_PROVENANCE_VERSION;
  source_event_id?: string | null;
  captured_at?: string | null;
  diagnostics?: RuntimeProvenanceDiagnostic[] | null;
};

/** Internal context used by isolated harnesses and process-bound writers. */
export interface RuntimeProvenanceContext extends RuntimeProvenanceInput {
  run_id: string;
  database_identity: string;
  canonical_root: string;
  database_role: string;
}

// Store-bound context keeps isolated harness provenance inside the process.
// The environment variable is only the transport used to cross a child
// process boundary; writers read this binding from the opened database handle.
const DATABASE_PROVENANCE_CONTEXT = new WeakMap<object, RuntimeProvenanceInput>();

export function bindRuntimeProvenanceContext(handle: object, context: RuntimeProvenanceInput): void {
  DATABASE_PROVENANCE_CONTEXT.set(handle, { ...context });
}

export function runtimeProvenanceContextFor(handle: object): RuntimeProvenanceInput | undefined {
  const context = DATABASE_PROVENANCE_CONTEXT.get(handle);
  return context === undefined ? undefined : { ...context };
}

const MAX_TEXT = 320;
const SECRET_PATTERN = /(authorization|bearer|password|passwd|api[_-]?key|secret|private[_-]?key|client[_-]?secret|token|cookie|credential)/iu;

function cleanText(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const redacted = redactCredentials(value).replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (redacted === "") return null;
  if (SECRET_PATTERN.test(redacted)) return REDACTED;
  return redacted.slice(0, max);
}

function enumValue<T extends readonly string[]>(value: unknown, values: T, fallback: T[number]): T[number] {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? value as T[number] : fallback;
}

function diagnostics(value: unknown): RuntimeProvenanceDiagnostic[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is RuntimeProvenanceDiagnostic => typeof item === "string" && (RUNTIME_PROVENANCE_DIAGNOSTICS as readonly string[]).includes(item))
    .slice(0, 16);
}

export function normalizeRuntimeProvenance(input: RuntimeProvenanceInput | undefined, eventId: string, capturedAt = new Date().toISOString()): RuntimeProvenanceEnvelope {
  const sourceEventId = cleanText(input?.source_event_id ?? eventId, 160) ?? eventId;
  const normalized: RuntimeProvenanceEnvelope = {
    version: RUNTIME_PROVENANCE_VERSION,
    origin_kind: enumValue(input?.origin_kind, RUNTIME_ORIGIN_KINDS, "UNKNOWN"),
    environment_class: enumValue(input?.environment_class, RUNTIME_ENVIRONMENT_CLASSES, "UNKNOWN"),
    attestation_level: enumValue(input?.attestation_level, RUNTIME_ATTESTATION_LEVELS, "UNKNOWN"),
    attestation_method: cleanText(input?.attestation_method),
    attestation_reference: cleanText(input?.attestation_reference),
    run_id: cleanText(input?.run_id, 160),
    session_id: cleanText(input?.session_id, 160),
    turn_id: cleanText(input?.turn_id, 160),
    tool_use_id: cleanText(input?.tool_use_id, 160),
    process_id: cleanText(input?.process_id, 80),
    parent_process_id: cleanText(input?.parent_process_id, 80),
    workspace_id: cleanText(input?.workspace_id, 240),
    project_id: cleanText(input?.project_id, 240),
    canonical_root: cleanText(input?.canonical_root, 1_024),
    database_identity: cleanText(input?.database_identity, 1_024),
    database_role: cleanText(input?.database_role, 160),
    source_event_id: sourceEventId,
    captured_at: cleanText(input?.captured_at ?? capturedAt, 80) ?? capturedAt,
    diagnostics: diagnostics(input?.diagnostics),
  };
  if (normalized.origin_kind === "UNKNOWN" && !normalized.diagnostics.includes("PROVENANCE_MISSING")) normalized.diagnostics.push("PROVENANCE_MISSING");
  if (normalized.attestation_level === "UNKNOWN" && !normalized.diagnostics.includes("ATTESTATION_INSUFFICIENT")) normalized.diagnostics.push("ATTESTATION_INSUFFICIENT");
  return normalized;
}

export const createRuntimeProvenance = normalizeRuntimeProvenance;

export function encodeRuntimeProvenance(value: RuntimeProvenanceEnvelope): string {
  const normalized = normalizeRuntimeProvenance(value, value.source_event_id, value.captured_at);
  const json = JSON.stringify(normalized);
  return `${RUNTIME_PROVENANCE_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

export function decodeRuntimeProvenance(value: unknown): RuntimeProvenanceEnvelope | null {
  if (typeof value !== "string" || !value.startsWith(RUNTIME_PROVENANCE_PREFIX)) return null;
  try {
    const json = Buffer.from(value.slice(RUNTIME_PROVENANCE_PREFIX.length), "base64url").toString("utf8");
    const parsed = JSON.parse(json) as RuntimeProvenanceInput;
    if (parsed.version !== RUNTIME_PROVENANCE_VERSION || typeof parsed.source_event_id !== "string") return null;
    return normalizeRuntimeProvenance(parsed, parsed.source_event_id, parsed.captured_at ?? undefined);
  } catch {
    return null;
  }
}

export const readRuntimeProvenance = decodeRuntimeProvenance;

export function splitRuntimeProvenanceRefs(value: unknown): { refs: string[]; provenance: RuntimeProvenanceEnvelope | null } {
  const raw = Array.isArray(value) ? value : [];
  let provenance: RuntimeProvenanceEnvelope | null = null;
  const refs: string[] = [];
  for (const item of raw) {
    const decoded = decodeRuntimeProvenance(item);
    if (decoded !== null) {
      if (provenance === null) provenance = decoded;
      continue;
    }
    if (typeof item === "string") refs.push(item);
  }
  return { refs, provenance };
}

export function appendRuntimeProvenanceRef(refs: string[], provenance: RuntimeProvenanceEnvelope): string[] {
  return [...refs.filter((ref) => !ref.startsWith(RUNTIME_PROVENANCE_PREFIX)), encodeRuntimeProvenance(provenance)];
}
