import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prepareReadOnlySnapshotInput } from "./read-only-snapshot.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export type BaselineStatus = "PASS" | "BLOCKED" | "NOT_MEASURED";

export interface BaselineFileMetadata {
  path: string;
  exists: boolean;
  bytes: number | null;
  sha256: string | null;
  changedDuringRead: boolean;
}

export interface BaselineCapability {
  status: "AVAILABLE" | "BLOCKED";
  onlineBackupApi: boolean;
  method: "SQLITE3_BACKUP_API" | "DATABASESYNC_SERIALIZE_WAL_COPY";
  reason: string | null;
}

export interface BaselineSnapshot {
  status: BaselineStatus;
  capturedAt: string;
  sourcePath: string;
  artifactPath: string | null;
  artifactSha256: string | null;
  artifactBytes: number | null;
  capability: BaselineCapability;
  sourceFiles: { database: BaselineFileMetadata; wal: BaselineFileMetadata; shm: BaselineFileMetadata };
  integrity: string | null;
  schemaVersion: number | null;
  tables: Record<string, { count: number; maxRowid: number; rowFingerprint: string }>;
  runtimeTraceIds: string[];
  runtimeTraceEventIds: string[];
  runtimeTraceRows: Array<Record<string, unknown>>;
  warnings: string[];
}

export interface CaptureBaselineOptions {
  databasePath: string;
  outputDirectory: string;
  label?: string;
}

export interface BaselineComparison {
  status: BaselineStatus;
  tablesChanged: string[];
  concurrentChanges: string[];
  correlatedTraceIds: string[];
  uncorrelatedTraceIds: string[];
  newRuntimeTraceEventIds: string[];
  uncorrelatedRuntimeTraceEventIds: string[];
  warnings: string[];
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function safeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 240);
}

function canonicalValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { type: "bytes", value: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
  }
  return value;
}

function readFileMetadata(path: string): BaselineFileMetadata {
  const resolved = resolve(path);
  if (!existsSync(resolved)) return { path: resolved, exists: false, bytes: null, sha256: null, changedDuringRead: false };
  try {
    const before = statSync(resolved).size;
    const bytes = readFileSync(resolved);
    const after = statSync(resolved).size;
    return { path: resolved, exists: true, bytes: bytes.length, sha256: sha256(bytes), changedDuringRead: before !== after || before !== bytes.length };
  } catch {
    return { path: resolved, exists: true, bytes: null, sha256: null, changedDuringRead: true };
  }
}

function schemaVersion(db: DatabaseSync): number | null {
  try {
    const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version?: unknown } | undefined;
    if (row?.version !== null && row?.version !== undefined) return Number(row.version);
  } catch { /* Older or unrelated SQLite databases may not have migrations. */ }
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version?: unknown }).user_version ?? 0);
  } catch { return null; }
}

function tableSummary(db: DatabaseSync): Record<string, { count: number; maxRowid: number; rowFingerprint: string }> {
  const output: Record<string, { count: number; maxRowid: number; rowFingerprint: string }> = {};
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name?: unknown }>;
  for (const row of rows) {
    const name = typeof row.name === "string" ? row.name : "";
    if (name === "") continue;
    try {
      const current = db.prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(rowid),0) AS max_rowid FROM ${identifier(name)}`).get() as { count?: unknown; max_rowid?: unknown };
      let rows: Array<Record<string, unknown>>;
      try {
        rows = db.prepare(`SELECT rowid AS __rowid__, * FROM ${identifier(name)} ORDER BY rowid`).all() as Array<Record<string, unknown>>;
      } catch {
        rows = db.prepare(`SELECT * FROM ${identifier(name)}`).all() as Array<Record<string, unknown>>;
        rows.sort((left, right) => JSON.stringify(canonicalValue(left)).localeCompare(JSON.stringify(canonicalValue(right))));
      }
      const logicalRows = rows.map((item) => canonicalValue(item));
      const fingerprint = sha256(Buffer.from(JSON.stringify({ name, rows: logicalRows }), "utf8"));
      output[name] = { count: Number(current?.count ?? 0), maxRowid: Number(current?.max_rowid ?? 0), rowFingerprint: fingerprint };
    } catch { output[name] = { count: 0, maxRowid: 0, rowFingerprint: "unavailable" }; }
  }
  return output;
}

function traceRows(db: DatabaseSync): { traceIds: string[]; eventIds: string[]; rows: Array<Record<string, unknown>> } {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_trace_events'").get();
  if (exists === undefined) return { traceIds: [], eventIds: [], rows: [] };
  const columns = (db.prepare("PRAGMA table_info(\"runtime_trace_events\")").all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? ""));
  const selected = ["id", "event_id", "trace_id", "session_id", "turn_id", "tool_use_id", "task_id", "source", "source_refs_json", "created_at"].filter((name) => columns.includes(name));
  if (selected.length === 0) return { traceIds: [], eventIds: [], rows: [] };
  const rows = db.prepare(`SELECT ${selected.map(identifier).join(",")} FROM "runtime_trace_events" ORDER BY rowid LIMIT 10000`).all() as Array<Record<string, unknown>>;
  const safeRows = rows.map((row) => {
    const safe: Record<string, unknown> = {};
    for (const key of selected) safe[key] = key === "source_refs_json" ? safeText(row[key]) : (typeof row[key] === "string" ? safeText(row[key]) : row[key]);
    return safe;
  });
  const values = (key: string) => [...new Set(safeRows.map((row) => row[key]).filter((value): value is string | number => typeof value === "string" || typeof value === "number").map(String))].sort();
  return { traceIds: values("trace_id"), eventIds: values("event_id"), rows: safeRows };
}

export function captureCanaryBaseline(options: CaptureBaselineOptions): BaselineSnapshot {
  const sourcePath = resolve(options.databasePath);
  guardDiagnosticPath({ env: process.env, path: sourcePath, readonly: true });
  const outputDirectory = resolve(options.outputDirectory);
  mkdirSync(outputDirectory, { recursive: true });
  const sourceFiles = {
    database: readFileMetadata(sourcePath),
    wal: readFileMetadata(`${sourcePath}-wal`),
    shm: readFileMetadata(`${sourcePath}-shm`),
  };
  const capability: BaselineCapability = {
    status: "BLOCKED",
    onlineBackupApi: false,
    method: "DATABASESYNC_SERIALIZE_WAL_COPY",
    reason: "sqlite3_backup Online Backup API is not exposed by Node DatabaseSync on this host; serialize of a copied DB/WAL pair is retained as diagnostic evidence only.",
  };
  const warnings = sourceFiles.database.changedDuringRead || sourceFiles.wal.changedDuringRead || sourceFiles.shm.changedDuringRead
    ? ["source_file_changed_during_read"]
    : [];
  let prepared: ReturnType<typeof prepareReadOnlySnapshotInput> | null = null;
  let db: DatabaseSync | null = null;
  try {
    prepared = prepareReadOnlySnapshotInput(sourcePath);
    db = new DatabaseSync(prepared.path, { readOnly: true });
    const integrity = String((db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown }).integrity_check ?? "");
    const tables = tableSummary(db);
    const traces = traceRows(db);
    const artifactName = `${options.label ?? "baseline"}-${Date.now()}-${basename(sourcePath)}.snapshot.db`;
    const artifactPath = join(outputDirectory, artifactName);
    copyFileSync(prepared.path, artifactPath);
    const artifact = readFileSync(artifactPath);
    return {
      status: "BLOCKED",
      capturedAt: new Date().toISOString(),
      sourcePath,
      artifactPath,
      artifactSha256: sha256(artifact),
      artifactBytes: artifact.length,
      capability,
      sourceFiles,
      integrity: integrity || null,
      schemaVersion: schemaVersion(db),
      tables,
      runtimeTraceIds: traces.traceIds,
      runtimeTraceEventIds: traces.eventIds,
      runtimeTraceRows: traces.rows,
      warnings,
    };
  } finally {
    try { db?.close(); } catch { /* preserve capture result */ }
    try { prepared?.cleanup?.(); } catch { /* preserve capture result */ }
  }
}

export function compareCanaryBaselines(before: BaselineSnapshot, after: BaselineSnapshot, canaryRunId?: string): BaselineComparison {
  const tablesChanged = [...new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])].filter((name) => JSON.stringify(before.tables[name]) !== JSON.stringify(after.tables[name])).sort();
  const beforeIds = new Set(before.runtimeTraceIds);
  const newIds = after.runtimeTraceIds.filter((id) => !beforeIds.has(id));
  const beforeEventIds = new Set(before.runtimeTraceEventIds);
  const newRuntimeTraceEventIds = after.runtimeTraceEventIds.filter((id) => !beforeEventIds.has(id));
  const correlatedRows = canaryRunId === undefined ? [] : after.runtimeTraceRows.filter((row) => Object.values(row).some((value) => value === canaryRunId));
  const correlated = new Set(correlatedRows.flatMap((row) => ["id", "event_id", "trace_id"].map((key) => row[key]).filter((value): value is string | number => typeof value === "string" || typeof value === "number").map(String)));
  const correlatedTraceIds = newIds.filter((id) => correlated.has(id));
  const uncorrelatedTraceIds = newIds.filter((id) => !correlated.has(id));
  const correlatedEventIds = new Set(correlatedRows.map((row) => row.event_id).filter((value): value is string => typeof value === "string"));
  const uncorrelatedRuntimeTraceEventIds = newRuntimeTraceEventIds.filter((id) => !correlatedEventIds.has(id));
  const concurrentChanges = [
    ...tablesChanged.filter((name) => name !== "runtime_trace_events"),
    ...uncorrelatedTraceIds.map((id) => `runtime_trace_events:${id}`),
  ];
  return {
    status: before.status === "BLOCKED" || after.status === "BLOCKED" ? "BLOCKED" : "PASS",
    tablesChanged,
    concurrentChanges,
    correlatedTraceIds,
    uncorrelatedTraceIds,
    newRuntimeTraceEventIds,
    uncorrelatedRuntimeTraceEventIds,
    warnings: [...new Set([...before.warnings, ...after.warnings])],
  };
}
