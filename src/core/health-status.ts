/** Read-only operational health snapshot. No migration, refresh or worker start. */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildObservabilityReport, readObservabilityRows } from "./observability.ts";
import { SCHEMA_VERSION } from "./store.ts";
import { getCodebaseMapStats } from "./codebase-map.ts";
import { readExperienceIngestStatus } from "./experience-ingest.ts";
import type { ExperienceStore } from "./experience.ts";
import { EVALUATION_STATUSES, type EvaluationStatus } from "./evaluation.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export const HEALTH_STATUS_SCHEMA_VERSION = 1;
export const HEALTH_STATES = ["HEALTHY", "DEGRADED", "BLOCKED", "UNKNOWN"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export interface HealthComponent {
  state: HealthState;
  observed: boolean;
  detail: string;
  checks: Record<string, unknown>;
}

export interface HealthReport {
  schema_version: number;
  state: HealthState;
  generated_at: string;
  read_only: true;
  primary_db: HealthComponent;
  codebase_map: HealthComponent;
  telemetry: HealthComponent;
  experience: HealthComponent;
  ai_panic: HealthComponent;
  sync: HealthComponent;
  evaluations: HealthComponent;
  limitations: string[];
}

function component(state: HealthState, detail: string, checks: Record<string, unknown> = {}, observed = state !== "UNKNOWN"): HealthComponent {
  return { state, observed, detail, checks };
}

function readOnly(path: string, env: Record<string, string | undefined> = process.env): { db: DatabaseSync; close: () => void } {
  guardDiagnosticPath({ env, path, readonly: true });
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only=ON");
  return { db, close: () => db.close() };
}

function dbHealth(path: string, env: Record<string, string | undefined>): HealthComponent {
  if (!existsSync(path)) return component("UNKNOWN", "database file is absent", { path });
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const quick = String((handle.db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined)?.quick_check ?? "unknown");
    const versions = handle.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version?: unknown }>;
    const current = versions.length === 0 ? null : Math.max(...versions.map((row) => Number(row.version)).filter(Number.isFinite));
    const state: HealthState = quick !== "ok" ? "DEGRADED" : current === SCHEMA_VERSION ? "HEALTHY" : current === null || current < SCHEMA_VERSION ? "BLOCKED" : "BLOCKED";
    return component(state, state === "HEALTHY" ? "read-only schema and integrity checks passed" : "schema compatibility or integrity check requires attention", { path, quick_check: quick, schema_version: current, required_schema_version: SCHEMA_VERSION });
  } catch (error) {
    return component("BLOCKED", "database could not be inspected read-only", { path, error_type: error instanceof Error ? error.name : "UNKNOWN" });
  } finally {
    try { handle?.close(); } catch { /* health is already degraded */ }
  }
}

export interface HealthOptions {
  dbPath: string;
  env?: Record<string, string | undefined>;
  mapRoot?: string;
  mapCacheDir?: string;
  observabilityPath?: string;
  experienceStore?: ExperienceStore;
  experiencePath?: string;
  aiPanicPath?: string;
  evaluationStatus?: EvaluationStatus;
}

function mapHealth(root: string | undefined, cacheDir: string | undefined): HealthComponent {
  if (root === undefined) return component("UNKNOWN", "no codebase root was supplied");
  try {
    const stats = getCodebaseMapStats(root, { cacheDir, verifyFreshness: true });
    const freshness = (stats as Record<string, unknown>).freshness_check as Record<string, unknown> | undefined;
    const fresh = String(freshness?.freshness ?? "UNKNOWN");
    const state: HealthState = fresh === "current_at_check" ? "HEALTHY" : fresh === "inconclusive" ? "UNKNOWN" : "DEGRADED";
    return component(state, state === "HEALTHY" ? "map is current at the read-only freshness check" : "map exists but is stale, outdated or incomplete", { stats });
  } catch (error) {
    return component("UNKNOWN", "map is unavailable in the supplied root/cache", { error_type: error instanceof Error ? error.name : "UNKNOWN" });
  }
}

function telemetryHealth(path: string | undefined, env: Record<string, string | undefined>): HealthComponent {
  if (path === undefined || !existsSync(path)) return component("UNKNOWN", "telemetry store is absent or disabled");
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const table = handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='observability_events'").get();
    if (table === undefined) return component("BLOCKED", "telemetry schema is missing", { path });
    const report = buildObservabilityReport(readObservabilityRows(path, {}, env));
    return component(report.status === "MEASURED" ? "HEALTHY" : "UNKNOWN", report.status === "MEASURED" ? "telemetry events are readable" : "no telemetry events observed", { report });
  } catch (error) {
    return component("BLOCKED", "telemetry store could not be inspected read-only", { path, error_type: error instanceof Error ? error.name : "UNKNOWN" });
  } finally { try { handle?.close(); } catch {} }
}

function auxDbHealth(path: string | undefined, label: string, env: Record<string, string | undefined>): HealthComponent {
  if (path === undefined || !existsSync(path)) return component("UNKNOWN", `${label} store is absent`);
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const quick = String((handle.db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined)?.quick_check ?? "unknown");
    return component(quick === "ok" ? "HEALTHY" : "DEGRADED", quick === "ok" ? `${label} store is readable` : `${label} integrity check failed`, { quick_check: quick, path });
  } catch (error) {
    return component("BLOCKED", `${label} store could not be read`, { error_type: error instanceof Error ? error.name : "UNKNOWN", path });
  } finally { try { handle?.close(); } catch {} }
}

function primarySubsystemHealth(path: string, label: string, requiredTables: readonly string[], env: Record<string, string | undefined>): HealthComponent {
  if (!existsSync(path)) return component("UNKNOWN", `${label} primary storage is absent`, { source: "primary.sqlite", path });
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const quick = String((handle.db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined)?.quick_check ?? "unknown");
    const placeholders = requiredTables.map(() => "?").join(",");
    const rows = handle.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${placeholders}) ORDER BY name`).all(...requiredTables) as Array<{ name?: unknown }>;
    const present = rows.map((row) => String(row.name ?? ""));
    const missing = requiredTables.filter((table) => !present.includes(table));
    const version = Number((handle.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version?: unknown } | undefined)?.version ?? 0);
    if (quick !== "ok") return component("DEGRADED", `${label} primary storage integrity check failed`, { source: "primary.sqlite", path, quick_check: quick, schema_version: version, tables: present, missing });
    if (missing.length > 0 || version < SCHEMA_VERSION) return component("BLOCKED", `${label} primary schema is not ready`, { source: "primary.sqlite", path, quick_check: quick, schema_version: version, required_schema_version: SCHEMA_VERSION, tables: present, missing });
    return component("HEALTHY", `${label} is readable in primary SQLite`, { source: "primary.sqlite", path, quick_check: quick, schema_version: version, tables: present });
  } catch (error) {
    return component("UNKNOWN", `${label} primary storage could not be inspected`, { source: "primary.sqlite", path, error_type: error instanceof Error ? error.name : "UNKNOWN" });
  } finally { try { handle?.close(); } catch {} }
}

function aiPanicHealth(path: string | undefined, primaryPath: string, env: Record<string, string | undefined>): HealthComponent {
  if (path === undefined) return primarySubsystemHealth(primaryPath, "AI Panic", ["ai_panic_meta", "ai_panic_tasks", "ai_panic_dispatches", "ai_panic_evidence"], env);
  if (!existsSync(path)) return component("UNKNOWN", "AI Panic store is absent");
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const quick = String((handle.db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined)?.quick_check ?? "unknown");
    const schema = handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ai_panic_tasks','ai_panic_evidence') ORDER BY name").all() as Array<{ name?: unknown }>;
    if (schema.length < 2) return component("UNKNOWN", "AI Panic schema is not initialized", { quick_check: quick, tables: schema.map((item) => item.name) });
    const tasks = handle.db.prepare("SELECT status,COUNT(*) AS n FROM ai_panic_tasks GROUP BY status").all() as Array<{ status?: unknown; n?: unknown }>;
    const activeLeases = Number((handle.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_tasks WHERE status='RUNNING' AND lease_until IS NOT NULL").get() as { n?: unknown }).n ?? 0);
    const expiredLeases = Number((handle.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_tasks WHERE status='RUNNING' AND lease_until IS NOT NULL AND lease_until < ?").get(new Date().toISOString()) as { n?: unknown }).n ?? 0);
    const retries = Number((handle.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_tasks WHERE attempt > 0").get() as { n?: unknown }).n ?? 0);
    const executionEvents = Number((handle.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_evidence WHERE event_type IN ('TOOL_EXECUTION_STARTED','TOOL_EXECUTION_COMPLETED','TOOL_EXECUTION_FAILED','TOOL_EXECUTION_CANCELLED','TEST_RUN_REPORTED','TEST_RUN_OBSERVED')").get() as { n?: unknown }).n ?? 0);
    const latestErrors = handle.db.prepare("SELECT event_type,occurred_at FROM ai_panic_evidence WHERE event_type IN ('TASK_FAILED','TASK_BLOCKED','TOOL_EXECUTION_FAILED') ORDER BY occurred_at DESC LIMIT 5").all() as Array<{ event_type?: unknown; occurred_at?: unknown }>;
    const checks = {
      quick_check: quick,
      task_statuses: Object.fromEntries(tasks.map((item) => [String(item.status), Number(item.n)])),
      execution_events: executionEvents,
      leases: { active: activeLeases, expired: expiredLeases },
      retries,
      latest_errors: latestErrors.map((item) => ({ event_type: String(item.event_type), occurred_at: String(item.occurred_at) })),
      path,
    };
    const state: HealthState = quick !== "ok" || expiredLeases > 0 ? "DEGRADED" : "HEALTHY";
    return component(state, state === "HEALTHY" ? "AI Panic store and execution counters are readable" : "AI Panic store is readable but needs attention", checks);
  } catch (error) {
    return component("BLOCKED", "AI Panic store could not be inspected read-only", { error_type: error instanceof Error ? error.name : "UNKNOWN", path });
  } finally { try { handle?.close(); } catch {} }
}

function syncHealth(path: string, env: Record<string, string | undefined>): HealthComponent {
  if (!existsSync(path)) return component("UNKNOWN", "primary database is absent");
  let handle: { db: DatabaseSync; close: () => void } | null = null;
  try {
    handle = readOnly(path, env);
    const table = handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_sync_peer_cursors'").get();
    if (table === undefined) return component("UNKNOWN", "sync state has not been initialized");
    const rows = handle.db.prepare("SELECT peer_id,sync_status,remote_cursor,pushed_cursor,updated_at FROM bb_sync_peer_cursors ORDER BY peer_id").all() as Array<Record<string, unknown>>;
    const blocked = rows.filter((row) => String(row.sync_status ?? "") !== "HEALTHY");
    return component(blocked.length === 0 ? "HEALTHY" : "DEGRADED", blocked.length === 0 ? "sync cursors are readable" : "one or more peers are not healthy", { peers: rows.length, unhealthy_peers: blocked.length });
  } catch (error) { return component("UNKNOWN", "sync state could not be inspected", { error_type: error instanceof Error ? error.name : "UNKNOWN" }); }
  finally { try { handle?.close(); } catch {} }
}

function experienceHealth(options: HealthOptions): HealthComponent {
  if (options.experienceStore !== undefined) {
    try {
      const ingest = readExperienceIngestStatus(options.experienceStore);
      if (ingest === null) return component("UNKNOWN", "experience ingest schema is absent; health check did not initialize it", { ingest_schema: "ABSENT" });
      return component("HEALTHY", "experience store handle supplied by caller", { ingest });
    }
    catch (error) { return component("DEGRADED", "experience ingest status could not be read", { error_type: error instanceof Error ? error.name : "UNKNOWN" }); }
  }
  return options.experiencePath === undefined
    ? primarySubsystemHealth(options.dbPath, "experience", ["experience_meta", "experience_precedents", "experience_recommendations", "experience_feedback", "experience_skill_procedures"], options.env ?? process.env)
    : auxDbHealth(options.experiencePath, "experience", options.env ?? process.env);
}

export function readHealthStatus(options: HealthOptions): HealthReport {
  const env = options.env ?? process.env;
  const primary = dbHealth(options.dbPath, env);
  const map = mapHealth(options.mapRoot, options.mapCacheDir);
  const telemetry = telemetryHealth(options.observabilityPath, env);
  const experience = experienceHealth(options);
  const aiPanic = aiPanicHealth(options.aiPanicPath, options.dbPath, env);
  const sync = syncHealth(options.dbPath, env);
  const evalState = options.evaluationStatus === undefined ? component("UNKNOWN", "no evaluation report supplied") : component(options.evaluationStatus === "PASS" ? "HEALTHY" : options.evaluationStatus === "BLOCKED" ? "BLOCKED" : options.evaluationStatus === "INCONCLUSIVE" ? "DEGRADED" : "DEGRADED", `evaluation status=${options.evaluationStatus}`, { status: options.evaluationStatus });
  const components = [primary, map, telemetry, experience, aiPanic, sync, evalState];
  const state: HealthState = components.some((item) => item.state === "BLOCKED") ? "BLOCKED" : components.some((item) => item.state === "DEGRADED") ? "DEGRADED" : components.every((item) => item.state === "HEALTHY") ? "HEALTHY" : "UNKNOWN";
  return {
    schema_version: HEALTH_STATUS_SCHEMA_VERSION, state, generated_at: new Date().toISOString(), read_only: true,
    primary_db: primary, codebase_map: map, telemetry, experience, ai_panic: aiPanic, sync, evaluations: evalState,
    limitations: ["Health reports observed availability only; source presence is not runtime proof.", "UNKNOWN means no safe observation was available and is not a successful check."],
  };
}

export function formatHealthStatus(report: HealthReport): string {
  const lines = [`state: ${report.state}`, `generated_at: ${report.generated_at}`, `read_only: ${String(report.read_only)}`, ""];
  for (const [name, value] of Object.entries(report).filter(([key]) => ["primary_db", "codebase_map", "telemetry", "experience", "ai_panic", "sync", "evaluations"].includes(key))) {
    const item = value as HealthComponent;
    lines.push(`${name}: ${item.state} observed=${String(item.observed)} detail=${item.detail}`);
  }
  return lines.join("\n") + "\n";
}
