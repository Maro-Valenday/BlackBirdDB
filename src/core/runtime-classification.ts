import type { ForensicRuntimeRow, ForensicClassificationStatus } from "./forensic-overlay.ts";

export const PROVENANCE_TOKEN_PREFIXES = [
  "BBDB_PROVENANCE_V1:",
  "bbdb:provenance:v1:",
] as const;

export type ProvenanceOriginKind =
  | "CODEX_HOOK" | "MCP" | "BAE" | "AI_PANIC" | "CLI" | "UI"
  | "TEST_HARNESS" | "MAINTENANCE" | "UNKNOWN";
export type ProvenanceEnvironmentClass = "TEST" | "LIVE_CANARY" | "RUNTIME" | "MAINTENANCE" | "UNKNOWN";
export type ProvenanceAttestationLevel = "HARNESS_BOUND" | "PROCESS_BOUND" | "HOST_REPORTED" | "OPERATOR_CORROBORATED" | "UNKNOWN";

export interface RuntimeProvenanceLike {
  origin_kind?: ProvenanceOriginKind | string;
  environment_class?: ProvenanceEnvironmentClass | string;
  attestation_level?: ProvenanceAttestationLevel | string;
  attestation_method?: string | null;
  attestation_reference?: string | null;
  run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  tool_use_id?: string | null;
  process_id?: string | null;
  parent_process_id?: string | null;
  workspace_id?: string | null;
  project_id?: string | null;
  canonical_root?: string | null;
  database_identity?: string | null;
  database_role?: string | null;
  source_event_id?: string | null;
  captured_at?: string | null;
  diagnostics?: string[];
}

export interface LiveClassificationResult {
  status: ForensicClassificationStatus;
  rationale: string;
  evidenceRefs: string[];
  diagnostics: Array<{ code: string; message: string }>;
}

function decodeToken(value: string): RuntimeProvenanceLike | null {
  const prefix = PROVENANCE_TOKEN_PREFIXES.find((candidate) => value.startsWith(candidate));
  if (!prefix) return null;
  try {
    const encoded = value.slice(prefix.length);
    const json = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? parsed as RuntimeProvenanceLike : null;
  } catch {
    return null;
  }
}

function objectProvenance(value: unknown): RuntimeProvenanceLike | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as RuntimeProvenanceLike;
}

/** Read the optional source-time envelope without changing legacy source refs. */
export function provenanceFromRuntimeRow(row: ForensicRuntimeRow): RuntimeProvenanceLike | null {
  const direct = objectProvenance(row.provenance);
  if (direct) return direct;
  const refs = row.source_refs_json;
  if (typeof refs !== "string") return null;
  try {
    const parsed = JSON.parse(refs) as unknown;
    if (Array.isArray(parsed)) {
      for (const value of parsed) {
        if (typeof value !== "string") continue;
        const decoded = decodeToken(value);
        if (decoded) return decoded;
      }
    } else if (parsed && typeof parsed === "object" && "provenance" in parsed) {
      return objectProvenance((parsed as { provenance?: unknown }).provenance);
    }
  } catch {
    return null;
  }
  return null;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function evidenceFor(row: ForensicRuntimeRow, provenance: RuntimeProvenanceLike): string[] {
  const refs = [
    `runtime:event:${String(row.event_id)}`,
    hasText(provenance.attestation_reference) ? `attestation:${provenance.attestation_reference}` : "",
    hasText(provenance.run_id) ? `run:${provenance.run_id}` : "",
  ];
  return refs.filter(Boolean).slice(0, 8);
}

/**
 * Classify only live rows that carry explicit, bounded provenance.  This is
 * intentionally conservative: missing or mismatched provenance remains
 * UNCLASSIFIED and never becomes production by inference.
 */
export function classifyLiveRuntimeRow(row: ForensicRuntimeRow): LiveClassificationResult {
  const provenance = provenanceFromRuntimeRow(row);
  if (!provenance) {
    return {
      status: "UNCLASSIFIED",
      rationale: "No source-time provenance envelope was present; origin is not established.",
      evidenceRefs: [`runtime:event:${String(row.event_id)}`],
      diagnostics: [
        { code: "PROVENANCE_MISSING", message: `event ${String(row.event_id)} has no provenance envelope` },
        { code: "UNCLASSIFIED_SOURCE", message: `event ${String(row.event_id)} remains unclassified` },
      ],
    };
  }

  const origin = String(provenance.origin_kind ?? "UNKNOWN");
  const environment = String(provenance.environment_class ?? "UNKNOWN");
  const attestation = String(provenance.attestation_level ?? "UNKNOWN");
  const evidenceRefs = evidenceFor(row, provenance);
  const diagnostics = (provenance.diagnostics ?? []).map((code) => ({ code: String(code), message: `provenance reported ${String(code)}` }));

  if (diagnostics.some((item) => item.code === "HOST_INPUT_MISMATCH" || item.code === "DB_IDENTITY_MISMATCH" || item.code === "DIRECT_ENTRYPOINT_ONLY")) {
    return {
      status: "UNCLASSIFIED",
      rationale: "Provenance identity checks reported a mismatch; classification is fail-closed.",
      evidenceRefs,
      diagnostics,
    };
  }

  if (origin === "TEST_HARNESS" && environment === "TEST" && attestation === "HARNESS_BOUND"
    && hasText(provenance.run_id) && hasText(provenance.database_identity)
    && ["TEST", "TEST_HARNESS"].includes(String(provenance.database_role ?? "").toUpperCase())) {
    diagnostics.push({ code: "TEST_DB_ISOLATION_CONFIRMED", message: "isolated test database and harness run are bound" });
    return {
      status: "CONFIRMED_TEST",
      rationale: "Typed test harness context and isolated test database identity are both present.",
      evidenceRefs,
      diagnostics,
    };
  }

  if (environment === "LIVE_CANARY" && hasText(provenance.run_id) && hasText(provenance.database_identity)
    && hasText(provenance.workspace_id)
    && String(provenance.database_role ?? "").toUpperCase() === "CANARY"
    && ["PROCESS_BOUND", "HOST_REPORTED", "OPERATOR_CORROBORATED"].includes(attestation)
    && ["CODEX_HOOK", "MCP", "CLI"].includes(origin)) {
    diagnostics.push({ code: "CANARY_RUN_CONFIRMED", message: "canary run and isolated database identity are bound" });
    if (origin === "CODEX_HOOK" && attestation === "HOST_REPORTED") {
      diagnostics.push({ code: "CODEX_HOOK_HOST_CONFIRMED", message: "host hook input supplied the Codex identity" });
    }
    return {
      status: "CONFIRMED_CANARY",
      rationale: "Live Canary provenance is bound to an isolated run and database; it is not production telemetry.",
      evidenceRefs,
      diagnostics,
    };
  }

  if (origin === "MAINTENANCE" || environment === "MAINTENANCE") {
    return {
      status: "MAINTENANCE",
      rationale: "Runtime event was explicitly emitted by a maintenance context.",
      evidenceRefs,
      diagnostics,
    };
  }

  if (environment === "RUNTIME" && attestation === "OPERATOR_CORROBORATED" && hasText(provenance.database_identity)) {
    return {
      status: "PRODUCTION_CANDIDATE",
      rationale: "Runtime provenance is corroborated but does not meet the threshold for confirmed production.",
      evidenceRefs,
      diagnostics,
    };
  }

  diagnostics.push({ code: "ATTESTATION_INSUFFICIENT", message: "provenance is present but insufficient for a stronger classification" });
  return {
    status: "UNCLASSIFIED",
    rationale: "Provenance was present but did not meet a classification threshold; origin remains unclassified.",
    evidenceRefs,
    diagnostics,
  };
}
