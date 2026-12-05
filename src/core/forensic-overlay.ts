import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { prepareReadOnlySnapshotInput } from "./read-only-snapshot.ts";
import { classifyLiveRuntimeRow } from "./runtime-classification.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export const FORENSIC_OVERLAY_FORMAT_VERSION = "1.0" as const;
export const FORENSIC_CLASSIFICATION_VERSION = "1.0" as const;
export const FORENSIC_BINDING_MODE = "snapshot-row-fingerprint-v1" as const;
export const FORENSIC_CLASSIFICATION_STATUSES = [
  "CONFIRMED_TEST",
  "CONFIRMED_CANARY",
  "CONFIRMED_PRODUCTION",
  "PRODUCTION_CANDIDATE",
  "MAINTENANCE",
  "AMBIGUOUS",
  "UNKNOWN",
  "DUPLICATE",
  "UNCLASSIFIED",
] as const;
export type ForensicClassificationStatus = (typeof FORENSIC_CLASSIFICATION_STATUSES)[number];

export interface ForensicRuntimeRow {
  id?: number;
  event_id: string;
  trace_id: string;
  parent_event_id?: string | null;
  component_id?: string | null;
  operation?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  tool_use_id?: string | null;
  task_id?: string | null;
  investigation_id?: string | null;
  skill_id?: string | null;
  project_scope?: string | null;
  workspace_scope?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  status?: string | null;
  source?: string | null;
  input_count?: number | null;
  output_count?: number | null;
  context_size?: number | null;
  source_refs_json?: string | null;
  reason?: string | null;
  safe_preview?: string | null;
  payload_hash?: string | null;
  created_at?: string | null;
  [key: string]: unknown;
}

export interface ForensicManifestEntry {
  id: number;
  eventId: string;
  traceId: string;
  fingerprint: string;
  status: Exclude<ForensicClassificationStatus, "UNCLASSIFIED">;
  rationale: string;
  evidenceRefs: string[];
}

export interface ForensicManifest {
  formatVersion: typeof FORENSIC_OVERLAY_FORMAT_VERSION;
  classificationVersion: typeof FORENSIC_CLASSIFICATION_VERSION;
  procedureId: string;
  bindingMode: typeof FORENSIC_BINDING_MODE;
  /** Trusted directory containing the immutable snapshot and evidence artifacts. */
  artifactRoot: string;
  classificationArtifact: {
    path: string;
    sha256: string;
    formatVersion: string;
  };
  reportArtifact: {
    path: string;
    sha256: string;
    formatVersion: string;
  };
  snapshot: {
    id: string;
    path: string;
    sha256: string;
    schemaVersion: number;
    cutoff: string;
    eventCount: number;
    traceCount: number;
  };
  entries: ForensicManifestEntry[];
}

export type ForensicDiagnosticCode =
  | "MANIFEST_MISSING"
  | "SNAPSHOT_MISSING"
  | "SNAPSHOT_MISMATCH"
  | "HASH_MISMATCH"
  | "DUPLICATE_CLASSIFICATION"
  | "UNKNOWN_EVENT_ID"
  | "MISSING_FINGERPRINT"
  | "FINGERPRINT_MISMATCH"
  | "CLASSIFICATION_CONFLICT"
  | "UNCLASSIFIED_LIVE_EVENT"
  | "UNSUPPORTED_MANIFEST_VERSION"
  | "CLASSIFICATION_ARTIFACT_MISSING"
  | "REPORT_ARTIFACT_MISSING"
  | "REPORT_CONFLICT"
  | "INVALID_MANIFEST"
  | "PROVENANCE_MISSING"
  | "HOST_INPUT_MISMATCH"
  | "UNKNOWN_PROCESS_IDENTITY"
  | "TEST_DB_ISOLATION_CONFIRMED"
  | "CANARY_RUN_CONFIRMED"
  | "CODEX_HOOK_HOST_CONFIRMED"
  | "DIRECT_ENTRYPOINT_ONLY"
  | "HOOK_NOT_TRUSTED"
  | "HOOK_CONFIG_NOT_ACTIVE"
  | "DB_IDENTITY_MISMATCH"
  | "UNCLASSIFIED_SOURCE"
  | "ATTESTATION_INSUFFICIENT";

export interface ForensicDiagnostic {
  code: ForensicDiagnosticCode;
  severity: "warning" | "error";
  message: string;
  id?: number;
  eventId?: string;
}

export interface ForensicCounts {
  raw: number;
  classified: number;
  confirmedTest: number;
  confirmedProduction: number;
  ambiguous: number;
  unknown: number;
  duplicate: number;
  unclassified: number;
  coverage: number;
}

export interface ForensicOverlayEvent extends ForensicRuntimeRow {
  forensicStatus: ForensicClassificationStatus;
  forensicRationale: string | null;
  forensicEvidenceRefs: string[];
  forensicFingerprint: string;
}

export interface ForensicOverlay {
  readonly active: boolean;
  readonly diagnostics: ForensicDiagnostic[];
  readonly manifest: ForensicManifest | null;
  readonly events: ForensicOverlayEvent[];
  readonly counts: ForensicCounts;
  readonly trustedOperational: ForensicOverlayEvent[];
  readonly rawTelemetry: ForensicOverlayEvent[];
  filter(statuses?: ForensicClassificationStatus[]): ForensicOverlayEvent[];
  rationale(eventId: string): { rationale: string | null; evidenceRefs: string[]; status: ForensicClassificationStatus } | null;
}

export interface LoadForensicOverlayOptions {
  sourceDbPath: string;
  manifestPath?: string;
  snapshotPath?: string;
  classificationPath?: string;
  reportPath?: string;
  snapshotId?: string;
  procedureId?: string;
  allowedSnapshotRoots?: string[];
}

const FINGERPRINT_FIELDS = [
  "id", "event_id", "trace_id", "parent_event_id", "component_id", "operation", "session_id",
  "turn_id", "tool_use_id", "task_id", "investigation_id", "skill_id", "project_scope",
  "workspace_scope", "started_at", "finished_at", "duration_ms", "status", "source", "input_count",
  "output_count", "context_size", "source_refs_json", "reason", "safe_preview", "payload_hash", "created_at",
] as const;

function stableValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

export function fingerprintForensicRow(row: ForensicRuntimeRow): string {
  const payload = Object.fromEntries(FINGERPRINT_FIELDS.map((field) => [field, stableValue(row[field])]));
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function resolveSnapshotPath(manifestPath: string, path: string): string {
  return isAbsolute(path) ? path : resolve(dirname(manifestPath), path);
}

function pathWithin(root: string, target: string): boolean {
  try {
    const canonicalRoot = realpathSync(resolve(root)).toLowerCase();
    const canonicalTarget = realpathSync(resolve(target)).toLowerCase();
    return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot + "\\");
  } catch {
    return false;
  }
}

const SENSITIVE_EVIDENCE = /(?:authorization|bearer|password|passwd|api[_-]?key|secret|private[_-]?key|client[_-]?secret|cookie|credential)\s*[:=]/iu;

function redactForensicText(value: unknown, max = 2_000): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1[REDACTED]")
    .replace(/((?:password|passwd|api[_-]?key|secret|private[_-]?key|client[_-]?secret|token|cookie|credential)\s*[:=]\s*)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim()
    .slice(0, max);
}

function safeEvidenceRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((ref): ref is string => typeof ref === "string" && ref.trim() !== "")
    .slice(0, 8)
    .map((ref) => redactForensicText(ref, 512));
}

function defaultEvidenceRefsFor(procedureId: string, classificationPath: string): string[] {
  return [
    `procedure:${procedureId}`,
    `classification:${basename(classificationPath)}`,
    "forensics/runtime-trace-reconciliation-final-20261114.md",
    "forensics/runtime-trace-recovery-plan-20261114.md",
  ];
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function classificationMatchesSnapshot(classification: Record<string, unknown>, source: ForensicRuntimeRow): boolean {
  if (!Object.prototype.hasOwnProperty.call(classification, "id")
    || !Object.prototype.hasOwnProperty.call(classification, "event_id")
    || !Object.prototype.hasOwnProperty.call(classification, "trace_id")) return false;
  return FINGERPRINT_FIELDS
    .filter((field) => Object.prototype.hasOwnProperty.call(classification, field))
    .every((field) => stableValue(classification[field]) === stableValue(source[field]));
}

function readSnapshotRows(path: string): { rows: ForensicRuntimeRow[]; schemaVersion: number; integrityOk: boolean } {
  guardDiagnosticPath({ env: process.env, path, readonly: true });
  const prepared = prepareReadOnlySnapshotInput(path);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(prepared.path, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
    const schema = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version?: unknown } | undefined;
    const rows = db.prepare("SELECT * FROM runtime_trace_events ORDER BY id").all() as unknown as ForensicRuntimeRow[];
    return { rows, schemaVersion: asCount(schema?.version), integrityOk: integrity?.integrity_check === "ok" };
  } finally {
    db?.close();
    prepared.cleanup?.();
  }
}

function classificationEntries(classificationPath: string): { snapshot: Record<string, unknown>; rows: Record<string, unknown>[] } {
  const value = readJson(classificationPath) as Record<string, unknown>;
  const rows = Array.isArray(value.rows) ? value.rows as Record<string, unknown>[] : [];
  return { snapshot: (value.snapshot_cutoff as Record<string, unknown> | undefined) ?? {}, rows };
}

function reportBindingDiagnostics(reportPath: string, manifest: Partial<ForensicManifest>, entries: ForensicManifestEntry[]): ForensicDiagnostic[] {
  const diagnostics: ForensicDiagnostic[] = [];
  try {
    const text = readFileSync(reportPath, "utf8");
    const snapshotHash = String(manifest.snapshot?.sha256 ?? "");
    const classificationName = manifest.classificationArtifact?.path === undefined ? "" : basename(manifest.classificationArtifact.path);
    if (snapshotHash === "" || !text.toLowerCase().includes(snapshotHash.toLowerCase())) {
      diagnostics.push({ code: "REPORT_CONFLICT", severity: "error", message: "report does not reference the bound snapshot hash" });
    }
    if (classificationName === "" || !text.includes(classificationName)) {
      diagnostics.push({ code: "REPORT_CONFLICT", severity: "error", message: "report does not reference the bound classification artifact" });
    }
    if (/\.json$/iu.test(reportPath)) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const classification = parsed.classification as Record<string, unknown> | undefined;
      const counts = classification?.counts as Record<string, unknown> | undefined;
      if (!counts || !Number.isInteger(classification?.row_count) || classification.row_count !== entries.length) {
        diagnostics.push({ code: "REPORT_CONFLICT", severity: "error", message: "structured report classification coverage is missing or mismatched" });
      } else {
        const expected: Record<string, number> = {};
        for (const entry of entries) expected[entry.status] = (expected[entry.status] ?? 0) + 1;
        for (const [status, count] of Object.entries(expected)) {
          if (Number(counts[status] ?? 0) !== count) diagnostics.push({ code: "REPORT_CONFLICT", severity: "error", message: `structured report count for ${status} does not match manifest` });
        }
      }
      const reportedSnapshot = classification?.snapshot as Record<string, unknown> | undefined;
      if (reportedSnapshot?.sha256 !== undefined && String(reportedSnapshot.sha256).toLowerCase() !== snapshotHash.toLowerCase()) {
        diagnostics.push({ code: "REPORT_CONFLICT", severity: "error", message: "structured report snapshot hash does not match manifest" });
      }
    }
  } catch (error) {
    diagnostics.push({ code: "REPORT_ARTIFACT_MISSING", severity: "error", message: error instanceof Error ? error.message : "report could not be read" });
  }
  return diagnostics;
}

export function buildForensicManifest(options: {
  snapshotPath: string;
  classificationPath: string;
  reportPath: string;
  artifactRoot?: string;
  snapshotId?: string;
  procedureId?: string;
  cutoff?: string;
  classificationFormatVersion?: string;
  reportFormatVersion?: string;
}): ForensicManifest {
  const snapshotPath = resolve(options.snapshotPath);
  const classificationPath = resolve(options.classificationPath);
  const reportPath = resolve(options.reportPath);
  const snapshot = readSnapshotRows(snapshotPath);
  if (!snapshot.integrityOk) throw new Error("snapshot integrity check failed");
  const classification = readJson(classificationPath) as Record<string, unknown>;
  const rows = Array.isArray(classification.rows) ? classification.rows as Record<string, unknown>[] : [];
  if (rows.length !== snapshot.rows.length) throw new Error(`classification coverage ${rows.length} does not match snapshot event count ${snapshot.rows.length}`);
  const byId = new Map<number, ForensicRuntimeRow>(snapshot.rows.map((row) => [Number(row.id), row]));
  const seenIds = new Set<number>();
  const seenEvents = new Set<string>();
  const entries: ForensicManifestEntry[] = [];
  const procedureId = options.procedureId ?? "runtime-trace-reconciliation-v1-conservative";
  const defaultEvidenceRefs = defaultEvidenceRefsFor(procedureId, classificationPath);
  for (const row of rows) {
    const id = Number(row.id);
    const source = byId.get(id);
    if (!source) throw new Error(`classification event id ${id} is absent from snapshot`);
    if (seenIds.has(id) || seenEvents.has(asString(row.event_id))) throw new Error(`duplicate classification identity for id ${id}`);
    seenIds.add(id);
    seenEvents.add(asString(row.event_id));
    if (!classificationMatchesSnapshot(row, source) || asString(row.event_id) !== asString(source.event_id) || asString(row.trace_id) !== asString(source.trace_id)) throw new Error(`classification row mismatch for id ${id}`);
    const status = asString(row.category) as ForensicClassificationStatus;
    if (!FORENSIC_CLASSIFICATION_STATUSES.includes(status) || status === "UNCLASSIFIED") throw new Error(`unsupported classification status for id ${id}`);
    entries.push({
      id,
      eventId: asString(row.event_id, asString(source.event_id)),
      traceId: asString(row.trace_id, asString(source.trace_id)),
      fingerprint: fingerprintForensicRow(source),
      status,
      rationale: redactForensicText(asString(row.evidence, "No rationale supplied by the classification procedure.")),
      evidenceRefs: Array.isArray(row.evidence_refs) && row.evidence_refs.length > 0
        ? safeEvidenceRefs(row.evidence_refs)
        : defaultEvidenceRefs,
    });
  }
  const cutoff = options.cutoff ?? asString((classification.snapshot_cutoff as Record<string, unknown> | undefined)?.latest_timestamp);
  return {
    formatVersion: FORENSIC_OVERLAY_FORMAT_VERSION,
    classificationVersion: FORENSIC_CLASSIFICATION_VERSION,
    procedureId,
    bindingMode: FORENSIC_BINDING_MODE,
    artifactRoot: resolve(options.artifactRoot ?? dirname(snapshotPath)),
    classificationArtifact: {
      path: classificationPath,
      sha256: sha256File(classificationPath),
      formatVersion: options.classificationFormatVersion ?? "runtime-trace-classification-redacted-v1",
    },
    reportArtifact: {
      path: reportPath,
      sha256: sha256File(reportPath),
      formatVersion: options.reportFormatVersion ?? "runtime-trace-reconciliation-report-v1",
    },
    snapshot: {
      id: options.snapshotId ?? basename(snapshotPath, ".db"),
      path: snapshotPath,
      sha256: sha256File(snapshotPath),
      schemaVersion: snapshot.schemaVersion,
      cutoff,
      eventCount: snapshot.rows.length,
      traceCount: new Set(snapshot.rows.map((row) => row.trace_id)).size,
    },
    entries,
  };
}

export function writeForensicManifest(path: string, manifest: ForensicManifest): void {
  writeFileSync(path, JSON.stringify(manifest, null, 2), { flag: "wx" });
}

export function validateForensicManifest(manifest: unknown, options: { manifestPath?: string; verifySnapshot?: boolean; allowedSnapshotRoots?: string[]; allowedArtifactRoots?: string[] } = {}): ForensicDiagnostic[] {
  const diagnostics: ForensicDiagnostic[] = [];
  if (!manifest || typeof manifest !== "object") return [{ code: "INVALID_MANIFEST", severity: "error", message: "manifest is not an object" }];
  const value = manifest as Partial<ForensicManifest>;
  if (value.formatVersion !== FORENSIC_OVERLAY_FORMAT_VERSION || value.classificationVersion !== FORENSIC_CLASSIFICATION_VERSION) {
    diagnostics.push({ code: "UNSUPPORTED_MANIFEST_VERSION", severity: "error", message: "manifest format or classification version is unsupported" });
  }
  if (!value.snapshot || typeof value.snapshot !== "object" || !Array.isArray(value.entries)) {
    diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest snapshot and entries are required" });
    return diagnostics;
  }
  if (!validText(value.procedureId, 256)) {
    diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest procedureId is required" });
  }
  if (value.bindingMode !== FORENSIC_BINDING_MODE) {
    diagnostics.push({ code: "UNSUPPORTED_MANIFEST_VERSION", severity: "error", message: "manifest binding mode is unsupported" });
  }
  if (!validText(value.artifactRoot, 1_024)) {
    diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest artifactRoot is required" });
  }
  for (const [name, artifact] of [["classificationArtifact", value.classificationArtifact], ["reportArtifact", value.reportArtifact]] as const) {
    if (artifact === undefined) {
      diagnostics.push({ code: name === "classificationArtifact" ? "CLASSIFICATION_ARTIFACT_MISSING" : "REPORT_ARTIFACT_MISSING", severity: "error", message: `${name} metadata is required` });
    } else if (!artifact || typeof artifact !== "object" || !validText(artifact.path, 1_024)
      || !/^[a-f0-9]{64}$/iu.test(String(artifact.sha256)) || !validText(artifact.formatVersion, 128)) {
      diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: `${name} metadata is invalid` });
    }
  }
  const snapshotMeta = value.snapshot as Partial<ForensicManifest["snapshot"]>;
  const cutoffMs = Date.parse(String(snapshotMeta.cutoff ?? ""));
  if (!validText(snapshotMeta.id, 256) || !validText(snapshotMeta.path, 1_024) || !/^[a-f0-9]{64}$/iu.test(String(snapshotMeta.sha256)) || !validText(snapshotMeta.cutoff, 128)
    || !Number.isFinite(cutoffMs)
    || !Number.isInteger(snapshotMeta.schemaVersion) || !Number.isInteger(snapshotMeta.eventCount) || snapshotMeta.eventCount < 0
    || !Number.isInteger(snapshotMeta.traceCount) || snapshotMeta.traceCount < 0) {
    diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest snapshot metadata is invalid" });
  }
  const entries = value.entries as ForensicManifestEntry[];
  const seenIds = new Set<number>();
  const seenEvents = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest entry is not an object" });
      continue;
    }
    if (!validText(entry.eventId, 512) || !validText(entry.traceId, 512) || !/^[a-f0-9]{64}$/iu.test(String(entry.fingerprint))
      || !validText(entry.rationale, 2_000) || !Array.isArray(entry.evidenceRefs) || entry.evidenceRefs.length > 8
      || entry.evidenceRefs.some((ref) => !validText(ref, 512))
      || SENSITIVE_EVIDENCE.test(entry.rationale) || entry.evidenceRefs.some((ref) => SENSITIVE_EVIDENCE.test(ref))) {
      diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: `manifest entry fields are invalid for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
    }
    if (!Number.isInteger(entry.id) || seenIds.has(entry.id) || seenEvents.has(entry.eventId)) {
      diagnostics.push({ code: "DUPLICATE_CLASSIFICATION", severity: "error", message: `duplicate classification identity for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
    }
    seenIds.add(entry.id);
    seenEvents.add(entry.eventId);
    if (!entry.fingerprint) diagnostics.push({ code: "MISSING_FINGERPRINT", severity: "error", message: `missing fingerprint for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
    if (!FORENSIC_CLASSIFICATION_STATUSES.includes(entry.status) || entry.status === "UNCLASSIFIED") diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `invalid classified status for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
  }
  if (options.verifySnapshot !== false) {
    const manifestPath = options.manifestPath ?? "";
    const declaredArtifactRoot = typeof value.artifactRoot === "string"
      ? resolveSnapshotPath(manifestPath, value.artifactRoot)
      : undefined;
    const artifactRoots = options.allowedArtifactRoots ?? options.allowedSnapshotRoots
      ?? (declaredArtifactRoot ? [declaredArtifactRoot] : manifestPath ? [dirname(resolve(manifestPath))] : []);
    let classificationRows: Record<string, unknown>[] | null = null;
    for (const [name, artifact] of [["classificationArtifact", value.classificationArtifact], ["reportArtifact", value.reportArtifact]] as const) {
      if (artifact === undefined || typeof artifact !== "object") continue;
      const artifactPath = resolveSnapshotPath(manifestPath, artifact.path);
      const missingCode = name === "classificationArtifact" ? "CLASSIFICATION_ARTIFACT_MISSING" : "REPORT_ARTIFACT_MISSING";
      if (!existsSync(artifactPath)) {
        diagnostics.push({ code: missingCode, severity: "error", message: `${name} is missing: ${artifactPath}` });
      } else {
        if (artifactRoots.length > 0 && !artifactRoots.some((root) => pathWithin(root, artifactPath))) {
          diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: `${name} is outside the allowed forensic root` });
        }
        try {
          const hashMatches = sha256File(artifactPath) === artifact.sha256;
          if (!hashMatches) diagnostics.push({ code: "HASH_MISMATCH", severity: "error", message: `${name} SHA-256 does not match manifest` });
          else if (name === "classificationArtifact") {
            try { classificationRows = classificationEntries(artifactPath).rows; }
            catch (error) { diagnostics.push({ code: "CLASSIFICATION_ARTIFACT_MISSING", severity: "error", message: error instanceof Error ? error.message : "classification artifact could not be parsed" }); }
          } else {
            diagnostics.push(...reportBindingDiagnostics(artifactPath, value, entries));
          }
        } catch (error) {
          diagnostics.push({ code: "HASH_MISMATCH", severity: "error", message: error instanceof Error ? error.message : `${name} could not be hashed` });
        }
      }
    }
    const snapshotPath = resolveSnapshotPath(manifestPath, value.snapshot.path);
    if (!existsSync(snapshotPath)) diagnostics.push({ code: "SNAPSHOT_MISSING", severity: "error", message: `snapshot is missing: ${snapshotPath}` });
    else {
      try {
        if (!statSync(snapshotPath).isFile()) diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "manifest snapshot path is not a regular file" });
        const roots = options.allowedSnapshotRoots
          ?? (declaredArtifactRoot ? [declaredArtifactRoot] : manifestPath ? [dirname(resolve(manifestPath))] : []);
        if (roots.length > 0 && !roots.some((root) => pathWithin(root, snapshotPath))) diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "manifest snapshot path is outside the allowed forensic root" });
        if (sha256File(snapshotPath) !== value.snapshot.sha256) diagnostics.push({ code: "HASH_MISMATCH", severity: "error", message: "snapshot SHA-256 does not match manifest" });
        const snapshot = readSnapshotRows(snapshotPath);
        if (!snapshot.integrityOk || snapshot.schemaVersion !== value.snapshot.schemaVersion || snapshot.rows.length !== value.snapshot.eventCount || entries.length !== snapshot.rows.length) diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "snapshot schema, integrity, or event count does not match manifest" });
        if (new Set(snapshot.rows.map((row) => row.trace_id)).size !== value.snapshot.traceCount) diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "snapshot trace count does not match manifest" });
        const byId = new Map(snapshot.rows.map((row) => [Number(row.id), row]));
        for (const entry of entries) {
          const row = byId.get(entry.id);
          if (!row) diagnostics.push({ code: "UNKNOWN_EVENT_ID", severity: "error", message: `manifest id ${entry.id} is absent from snapshot`, id: entry.id, eventId: entry.eventId });
          else {
            if (row.event_id !== entry.eventId || row.trace_id !== entry.traceId) diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `event or trace identity mismatch for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
            if (fingerprintForensicRow(row) !== entry.fingerprint) diagnostics.push({ code: "FINGERPRINT_MISMATCH", severity: "error", message: `fingerprint mismatch for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
          }
        }
        if (classificationRows !== null) {
          const classificationById = new Map<number, Record<string, unknown>>();
          for (const row of classificationRows) {
            const id = Number(row.id);
            if (!Number.isInteger(id) || classificationById.has(id)) {
              diagnostics.push({ code: "DUPLICATE_CLASSIFICATION", severity: "error", message: `classification artifact contains duplicate id ${row.id}` });
              continue;
            }
            classificationById.set(id, row);
          }
          if (classificationRows.length !== entries.length) diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "classification artifact row count does not match manifest" });
          for (const entry of entries) {
            const row = classificationById.get(entry.id);
            if (!row) {
              diagnostics.push({ code: "UNKNOWN_EVENT_ID", severity: "error", message: `classification artifact is missing id ${entry.id}`, id: entry.id, eventId: entry.eventId });
              continue;
            }
            if (asString(row.event_id) !== entry.eventId || asString(row.trace_id) !== entry.traceId || asString(row.category) !== entry.status) {
              diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `classification artifact identity or status mismatch for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
            }
            const rationale = redactForensicText(asString(row.evidence, "No rationale supplied by the classification procedure."));
            if (rationale !== entry.rationale) diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `classification rationale mismatch for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
            const evidenceRefs = Array.isArray(row.evidence_refs) && row.evidence_refs.length > 0
              ? safeEvidenceRefs(row.evidence_refs)
              : defaultEvidenceRefsFor(String(value.procedureId), String(value.classificationArtifact?.path ?? ""));
            if (JSON.stringify(evidenceRefs) !== JSON.stringify(entry.evidenceRefs)) {
              diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `classification evidence references mismatch for id ${entry.id}`, id: entry.id, eventId: entry.eventId });
            }
          }
        }
      } catch (error) {
        diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: error instanceof Error ? error.message : "snapshot could not be read" });
      }
    }
  }
  return diagnostics;
}

function emptyCounts(): ForensicCounts { return { raw: 0, classified: 0, confirmedTest: 0, confirmedProduction: 0, ambiguous: 0, unknown: 0, duplicate: 0, unclassified: 0, coverage: 0 }; }

function countsFor(events: ForensicOverlayEvent[]): ForensicCounts {
  const counts = emptyCounts(); counts.raw = events.length;
  for (const event of events) {
    if (event.forensicStatus === "CONFIRMED_TEST") counts.confirmedTest += 1;
    else if (event.forensicStatus === "CONFIRMED_PRODUCTION") counts.confirmedProduction += 1;
    else if (event.forensicStatus === "AMBIGUOUS") counts.ambiguous += 1;
    else if (event.forensicStatus === "UNKNOWN") counts.unknown += 1;
    else if (event.forensicStatus === "DUPLICATE") counts.duplicate += 1;
    else counts.unclassified += 1;
  }
  counts.classified = counts.raw - counts.unclassified;
  counts.coverage = counts.raw === 0 ? 1 : counts.classified / counts.raw;
  return counts;
}

function failClosed(overlay: ForensicOverlay, diagnostics: ForensicDiagnostic[]): ForensicOverlay {
  const events = overlay.events.map((event) => ({
    ...event,
    forensicStatus: "UNCLASSIFIED" as const,
    forensicRationale: null,
    forensicEvidenceRefs: [],
  }));
  return {
    ...overlay,
    active: false,
    manifest: null,
    diagnostics: [...overlay.diagnostics, ...diagnostics],
    events,
    rawTelemetry: events,
    trustedOperational: [],
    counts: countsFor(events),
    filter: (statuses) => statuses && statuses.length > 0 ? events.filter((event) => statuses.includes(event.forensicStatus)) : events,
    rationale: (eventId) => {
      const event = events.find((candidate) => candidate.event_id === eventId);
      return event ? { rationale: null, evidenceRefs: [], status: "UNCLASSIFIED" as const } : null;
    },
  };
}

export function createForensicOverlay(options: {
  sourcePath: string;
  manifestPath?: string;
  manifest?: ForensicManifest;
  allowedSnapshotRoots?: string[];
}): ForensicOverlay {
  const diagnostics: ForensicDiagnostic[] = [];
  let manifest = options.manifest ?? null;
  if (!manifest && options.manifestPath) {
    if (!existsSync(options.manifestPath)) diagnostics.push({ code: "MANIFEST_MISSING", severity: "error", message: `manifest is missing: ${options.manifestPath}` });
    else {
      try { manifest = readJson(options.manifestPath) as ForensicManifest; } catch { diagnostics.push({ code: "INVALID_MANIFEST", severity: "error", message: "manifest JSON could not be parsed" }); }
    }
  }
  if (manifest) diagnostics.push(...validateForensicManifest(manifest, { manifestPath: options.manifestPath, allowedSnapshotRoots: options.allowedSnapshotRoots, allowedArtifactRoots: options.allowedSnapshotRoots }));
  let rows: ForensicRuntimeRow[] = [];
  let sourceSchemaVersion: number | null = null;
  try {
    const source = readSnapshotRows(resolve(options.sourcePath));
    rows = source.rows;
    sourceSchemaVersion = source.schemaVersion;
  } catch (error) {
    diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: error instanceof Error ? error.message : "source database could not be read" });
  }
  const safe = diagnostics.some((diagnostic) => diagnostic.severity === "error") ? null : manifest;
  if (safe !== null && sourceSchemaVersion !== safe.snapshot.schemaVersion) {
    diagnostics.push({
      code: "SNAPSHOT_MISMATCH",
      severity: "error",
      message: `source schema version ${sourceSchemaVersion ?? "UNKNOWN"} does not match manifest snapshot schema version ${safe.snapshot.schemaVersion}`,
    });
  }
  const entriesById = new Map((safe?.entries ?? []).map((entry) => [entry.id, entry]));
  const maxManifestId = safe?.entries.reduce((max, entry) => Math.max(max, entry.id), 0) ?? 0;
  const cutoffMs = safe?.snapshot.cutoff ? Date.parse(safe.snapshot.cutoff) : Number.NaN;
  const events = rows.map((row) => {
    const entry = entriesById.get(Number(row.id));
    const fingerprint = fingerprintForensicRow(row);
    const matched = entry && entry.eventId === row.event_id && entry.fingerprint === fingerprint ? entry : undefined;
    let liveStatus: ForensicClassificationStatus = "UNCLASSIFIED";
    let liveRationale: string | null = null;
    let liveEvidenceRefs: string[] = [];
    if (safe && entry && entry.eventId !== row.event_id) {
      diagnostics.push({ code: "CLASSIFICATION_CONFLICT", severity: "error", message: `event identity mismatch for id ${row.id}`, id: Number(row.id), eventId: row.event_id });
    } else if (safe && entry && entry.fingerprint !== fingerprint) {
      diagnostics.push({ code: "FINGERPRINT_MISMATCH", severity: "error", message: `fingerprint mismatch for id ${row.id}`, id: Number(row.id), eventId: row.event_id });
    } else if (safe && !entry) {
      const startedMs = Date.parse(String(row.started_at ?? ""));
      const isNewLiveEvent = Number(row.id) > maxManifestId || (Number.isFinite(cutoffMs) && Number.isFinite(startedMs) && startedMs > cutoffMs);
      if (isNewLiveEvent) {
        const classified = classifyLiveRuntimeRow(row);
        liveStatus = classified.status;
        liveRationale = classified.rationale;
        liveEvidenceRefs = classified.evidenceRefs;
        if (classified.status === "UNCLASSIFIED") {
          diagnostics.push({ code: "UNCLASSIFIED_LIVE_EVENT", severity: "warning", message: `new event ${row.event_id} is outside the forensic cutoff`, id: Number(row.id), eventId: row.event_id });
        }
        for (const item of classified.diagnostics) {
          diagnostics.push({ code: item.code as ForensicDiagnosticCode, severity: "warning", message: item.message, id: Number(row.id), eventId: row.event_id });
        }
      } else {
        diagnostics.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: `event ${row.event_id} is absent from the bound snapshot`, id: Number(row.id), eventId: row.event_id });
      }
    }
    return {
      ...row,
      forensicStatus: matched?.status ?? liveStatus,
      forensicRationale: matched?.rationale ?? liveRationale,
      forensicEvidenceRefs: matched?.evidenceRefs ?? liveEvidenceRefs,
      forensicFingerprint: fingerprint,
    };
  });
  if (safe) {
    const sourceIds = new Set(rows.map((row) => Number(row.id)));
    for (const entry of safe.entries) {
      if (!sourceIds.has(entry.id)) {
        diagnostics.push({ code: "UNKNOWN_EVENT_ID", severity: "error", message: `manifest id ${entry.id} is absent from the current source`, id: entry.id, eventId: entry.eventId });
      }
    }
  }
  const active = safe !== null && !diagnostics.some((diagnostic) => diagnostic.severity === "error");
  const visible = active ? events : events.map((event) => ({ ...event, forensicStatus: "UNCLASSIFIED" as const, forensicRationale: null, forensicEvidenceRefs: [] }));
  const counts = countsFor(visible);
  const api: ForensicOverlay = {
    active,
    diagnostics,
    manifest: active ? safe : null,
    events: visible,
    counts,
    trustedOperational: visible.filter((event) => event.forensicStatus === "CONFIRMED_PRODUCTION"),
    rawTelemetry: visible,
    filter: (statuses) => statuses && statuses.length > 0 ? visible.filter((event) => statuses.includes(event.forensicStatus)) : visible,
    rationale: (eventId) => {
      const event = visible.find((candidate) => candidate.event_id === eventId);
      return event ? { rationale: event.forensicRationale, evidenceRefs: event.forensicEvidenceRefs, status: event.forensicStatus } : null;
    },
  };
  return api;
}

/** UI-facing loader. It can build an in-memory manifest from the immutable snapshot and redacted classification. */
export function loadForensicOverlay(options: LoadForensicOverlayOptions): ForensicOverlay {
  if (options.manifestPath) {
    const overlay = createForensicOverlay({ sourcePath: options.sourceDbPath, manifestPath: options.manifestPath, allowedSnapshotRoots: options.allowedSnapshotRoots });
    const mismatches: ForensicDiagnostic[] = [];
    try {
      const manifest = readJson(options.manifestPath) as Partial<ForensicManifest>;
      const expectedSnapshot = manifest.snapshot?.path === undefined ? null : resolveSnapshotPath(options.manifestPath, manifest.snapshot.path);
      const expectedClassification = manifest.classificationArtifact?.path === undefined ? null : resolveSnapshotPath(options.manifestPath, manifest.classificationArtifact.path);
      const expectedReport = manifest.reportArtifact?.path === undefined ? null : resolveSnapshotPath(options.manifestPath, manifest.reportArtifact.path);
      if (options.snapshotPath !== undefined && (expectedSnapshot === null || resolve(options.snapshotPath) !== resolve(expectedSnapshot))) mismatches.push({ code: "SNAPSHOT_MISMATCH", severity: "error", message: "caller snapshot path does not match manifest snapshot" });
      if (options.classificationPath !== undefined && (expectedClassification === null || resolve(options.classificationPath) !== resolve(expectedClassification))) mismatches.push({ code: "CLASSIFICATION_ARTIFACT_MISSING", severity: "error", message: "caller classification path does not match manifest artifact" });
      if (options.reportPath !== undefined && (expectedReport === null || resolve(options.reportPath) !== resolve(expectedReport))) mismatches.push({ code: "REPORT_ARTIFACT_MISSING", severity: "error", message: "caller report path does not match manifest artifact" });
    } catch (error) {
      mismatches.push({ code: "INVALID_MANIFEST", severity: "error", message: error instanceof Error ? error.message : "manifest path binding could not be checked" });
    }
    return mismatches.length === 0 ? overlay : failClosed(overlay, mismatches);
  }
  if (options.snapshotPath && options.classificationPath) {
    try {
      if (!options.reportPath) throw new Error("reportPath is required when building a forensic manifest");
      const manifest = buildForensicManifest({
        snapshotPath: options.snapshotPath,
        classificationPath: options.classificationPath,
        reportPath: options.reportPath,
        snapshotId: options.snapshotId,
        procedureId: options.procedureId,
      });
      return createForensicOverlay({ sourcePath: options.sourceDbPath, manifest, allowedSnapshotRoots: options.allowedSnapshotRoots });
    } catch (error) {
      const message = error instanceof Error ? error.message : "forensic manifest could not be built";
      const fallback = createForensicOverlay({ sourcePath: options.sourceDbPath });
      return failClosed(fallback, [{ code: "INVALID_MANIFEST", severity: "error", message }]);
    }
  }
  return createForensicOverlay({ sourcePath: options.sourceDbPath });
}
