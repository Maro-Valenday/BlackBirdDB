import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MemoryIdentity } from "../memory-brain/contracts.ts";

const MAX_VALUE = 240;

export interface PilotBinding {
  readonly approvedSession: string;
  readonly actualSession: string;
  readonly project: string;
  readonly root: string;
  readonly sourcePath: string;
  readonly loadedAt: string;
}

export interface PilotBindingDiagnostics {
  readonly sourcePath: string;
  readonly approvedSessionFingerprint: string;
  readonly actualSessionFingerprint: string;
  readonly project: string;
  readonly rootFingerprint: string;
  readonly loadedAt: string;
}

export interface PilotBindingMatch {
  readonly identity: MemoryIdentity | null;
  readonly reason: "MATCH" | "BINDING_MISSING" | "SESSION_MISMATCH" | "PROJECT_MISMATCH" | "ROOT_MISMATCH";
  readonly actualSessionFingerprint: string;
  readonly approvedSessionFingerprint: string;
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function safeString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`BBDB_PILOT_BINDING_${field}_INVALID`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VALUE || /[\r\n\0]/u.test(trimmed)) throw new Error(`BBDB_PILOT_BINDING_${field}_INVALID`);
  return trimmed;
}

export function loadPilotBinding(path: string | undefined): PilotBinding {
  const sourcePath = typeof path === "string" && path.trim() !== "" ? resolve(path) : "";
  if (!sourcePath) throw new Error("BBDB_PILOT_BINDING_REQUIRED");
  let raw: string;
  try { raw = readFileSync(sourcePath, "utf8"); } catch { throw new Error("BBDB_PILOT_BINDING_UNREADABLE"); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("BBDB_PILOT_BINDING_INVALID_JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("BBDB_PILOT_BINDING_SHAPE_INVALID");
  const object = parsed as Record<string, unknown>;
  if (object.schema !== 1) throw new Error("BBDB_PILOT_BINDING_SCHEMA_INVALID");
  const allowed = new Set(["schema", "approved_session", "actual_session", "project", "root"]);
  if (Object.keys(object).some((key) => !allowed.has(key))) throw new Error("BBDB_PILOT_BINDING_FIELDS_INVALID");
  return {
    approvedSession: safeString(object.approved_session, "APPROVED_SESSION"),
    actualSession: safeString(object.actual_session, "ACTUAL_SESSION"),
    project: safeString(object.project, "PROJECT"),
    root: safeString(object.root, "ROOT"),
    sourcePath,
    loadedAt: new Date().toISOString(),
  };
}

export function pilotBindingDiagnostics(binding: PilotBinding): PilotBindingDiagnostics {
  return {
    sourcePath: binding.sourcePath,
    approvedSessionFingerprint: fingerprint(binding.approvedSession),
    actualSessionFingerprint: fingerprint(binding.actualSession),
    project: binding.project,
    rootFingerprint: fingerprint(binding.root),
    loadedAt: binding.loadedAt,
  };
}

export function matchPilotBinding(binding: PilotBinding | null, sessionId: string | null, project: string, root: string): PilotBindingMatch {
  const actualSessionFingerprint = fingerprint(sessionId?.trim() ?? "");
  if (binding === null) return { identity: null, reason: "BINDING_MISSING", actualSessionFingerprint, approvedSessionFingerprint: "none" };
  const approvedSessionFingerprint = fingerprint(binding.approvedSession);
  if (binding.project !== project) return { identity: null, reason: "PROJECT_MISMATCH", actualSessionFingerprint, approvedSessionFingerprint };
  if (binding.root !== root) return { identity: null, reason: "ROOT_MISMATCH", actualSessionFingerprint, approvedSessionFingerprint };
  if (sessionId?.trim() !== binding.actualSession) return { identity: null, reason: "SESSION_MISMATCH", actualSessionFingerprint, approvedSessionFingerprint };
  return { identity: { project: binding.project, root: binding.root, session: binding.approvedSession }, reason: "MATCH", actualSessionFingerprint, approvedSessionFingerprint };
}

