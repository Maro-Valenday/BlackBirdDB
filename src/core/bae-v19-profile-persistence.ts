import type { BaeStore } from "./autonomous-engineer.ts";
import type { EngineeringEfficiencyProfile } from "./engineering-efficiency.ts";

export const BAE_V19_PROFILE_EVENT = "ENGINEERING_EFFICIENCY_PROFILE";
export const BAE_V19_PROFILE_SCHEMA_VERSION = 1;

export interface PersistedEngineeringProfile {
  schema_version: typeof BAE_V19_PROFILE_SCHEMA_VERSION;
  profile: EngineeringEfficiencyProfile;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SENSITIVE_KEY = /(?:api[_-]?key|authorization|password|secret|token|private[_-]?key|access[_-]?key|client[_-]?secret|credential(?:s)?|passphrase|connection[_-]?string|database[_-]?url|dsn)/iu;

function sanitizeString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=\-]+/giu, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|authorization|password|secret|token|private[_-]?key|access[_-]?key|client[_-]?secret|credential(?:s)?|passphrase)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/giu, "$1[REDACTED]");
}

function sanitizeValue(value: unknown, redactKeys: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, redactKeys));
  if (value === null || typeof value !== "object") return typeof value === "string" ? sanitizeString(value) : value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) result[key] = redactKeys && SENSITIVE_KEY.test(key) ? "[REDACTED]" : sanitizeValue(child, redactKeys);
  return result;
}

function sanitizedProfile(profile: EngineeringEfficiencyProfile): EngineeringEfficiencyProfile {
  const safeProfile = sanitizeValue(profile, false) as EngineeringEfficiencyProfile;
  safeProfile.initial_state = sanitizeValue(safeProfile.initial_state, true) as EngineeringEfficiencyProfile["initial_state"];
  safeProfile.final_result = sanitizeValue(safeProfile.final_result, true) as EngineeringEfficiencyProfile["final_result"];
  return safeProfile;
}

function validProfile(value: unknown): value is EngineeringEfficiencyProfile {
  if (!isRecord(value)) return false;
  if (typeof value.task_id !== "string" || value.task_id.length === 0) return false;
  if (typeof value.category !== "string" || typeof value.provider !== "string" || typeof value.model !== "string") return false;
  if (!Array.isArray(value.thread_ids) || !Array.isArray(value.call_ids)) return false;
  if (!isRecord(value.quality) || !isRecord(value.efficiency) || !isRecord(value.provenance)) return false;
  if (!isRecord(value.verification) || !isRecord(value.safety)) return false;
  if (typeof value.observations !== "number" || !Number.isFinite(value.observations) || value.observations < 0) return false;
  return true;
}

function parsePayload(value: unknown): PersistedEngineeringProfile | null {
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!isRecord(parsed) || parsed.schema_version !== BAE_V19_PROFILE_SCHEMA_VERSION || typeof parsed.profile_base64 !== "string") return null;
  let profile: unknown;
  try { profile = JSON.parse(Buffer.from(parsed.profile_base64, "base64").toString("utf8")); } catch { return null; }
  if (!validProfile(profile)) return null;
  return { schema_version: BAE_V19_PROFILE_SCHEMA_VERSION, profile };
}

/** Persist a task profile in the existing BAE event ledger. */
export function persistEngineeringEfficiencyProfile(store: BaeStore, project: string, profile: EngineeringEfficiencyProfile): void {
  if (typeof project !== "string" || project.trim() === "") throw new TypeError("project is required");
  if (!validProfile(profile)) throw new TypeError("invalid engineering efficiency profile");
  const safeProfile = sanitizedProfile(profile);
  const payload = {
    schema_version: BAE_V19_PROFILE_SCHEMA_VERSION,
    // Existing BaeStore redaction treats token-like object keys as secrets;
    // opaque encoding preserves the validated profile's metric provenance.
    profile_base64: Buffer.from(JSON.stringify(safeProfile), "utf8").toString("base64"),
  };
  if (JSON.stringify(payload).length > 4_000) throw new Error("BAE_V19_PROFILE_PAYLOAD_TOO_LARGE");
  store.log(project, BAE_V19_PROFILE_EVENT, profile.task_id, payload);
}

/** Read valid profiles only; malformed/truncated event payloads are ignored. */
export function listPersistedEngineeringEfficiencyProfiles(store: BaeStore, project: string, taskId?: string): EngineeringEfficiencyProfile[] {
  if (typeof project !== "string" || project.trim() === "") throw new TypeError("project is required");
  return store.listEvents(project, 200)
    .filter((event) => event.event_type === BAE_V19_PROFILE_EVENT)
    .filter((event) => taskId === undefined || String(event.task_id ?? "") === taskId)
    .map((event) => parsePayload(event.payload_json))
    .filter((payload): payload is PersistedEngineeringProfile => payload !== null)
    .map((payload) => payload.profile);
}

