import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  compareDatabaseIdentities,
  inspectDatabaseIdentity,
  type DatabaseIdentity,
  type DatabaseIdentityComparison,
} from "./database-identity.ts";
import { buildIntegrationMatrix, validateComponentRegistry } from "./component-registry.ts";
import { dbPathFromEnv, SCHEMA_VERSION } from "./store.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export const DIAGNOSTIC_STATUSES = ["PASS", "FAIL", "BLOCKED", "UNKNOWN", "NOT_APPLICABLE"] as const;
export type DiagnosticStatus = (typeof DIAGNOSTIC_STATUSES)[number];

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: DiagnosticStatus;
  reason: string;
  evidence: Readonly<Record<string, unknown>>;
}

export interface DiagnosticProbe {
  status: DiagnosticStatus;
  reason: string;
  evidence?: Readonly<Record<string, unknown>>;
}

export interface GuidedDiagnosticsOptions {
  dbPath?: string;
  root?: string;
  env?: Record<string, string | undefined>;
  pid?: number;
  identities?: readonly DatabaseIdentity[];
  mcp?: DiagnosticProbe;
  baeProvider?: DiagnosticProbe;
  codexHooks?: DiagnosticProbe;
  projectIsolation?: DiagnosticProbe;
}

export interface RuntimeTraceHealth {
  status: DiagnosticStatus;
  reason: string;
  evidence: Readonly<Record<string, unknown>>;
}

export interface GuidedDiagnosticsReport {
  generatedAt: string;
  readOnly: true;
  databaseComparison: DatabaseIdentityComparison;
  identities: readonly DatabaseIdentity[];
  checks: readonly DiagnosticCheck[];
  runtimeTrace: RuntimeTraceHealth;
  registryIssues: readonly ReturnType<typeof validateComponentRegistry>[number][];
  matrixRows: number;
}

function probe(id: string, label: string, value: DiagnosticProbe | undefined, fallback: DiagnosticProbe): DiagnosticCheck {
  const selected = value ?? fallback;
  return { id, label, status: selected.status, reason: selected.reason, evidence: safeEvidence(selected.evidence) };
}

const SENSITIVE_EVIDENCE_KEY = /(token|secret|password|authorization|cookie|credential|api[_-]?key|access[_-]?key)/iu;
const URL_EVIDENCE = /^https?:\/\//iu;

/** Keep injected probe data useful for diagnostics without turning it into a secret sink. */
function safeEvidence(value: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, unknown>> {
  const sanitize = (input: unknown, depth: number): unknown => {
    if (depth > 3) return "[TRUNCATED_DEPTH]";
    if (typeof input === "string") {
      if (URL_EVIDENCE.test(input)) return "[URL_REDACTED]";
      return input.length > 500 ? `${input.slice(0, 500)}...[TRUNCATED]` : input;
    }
    if (input === null || typeof input === "number" || typeof input === "boolean") return input;
    if (Array.isArray(input)) return input.slice(0, 32).map((item) => sanitize(item, depth + 1));
    if (typeof input === "object") {
      const output: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(input as Record<string, unknown>).slice(0, 32)) {
        output[key] = SENSITIVE_EVIDENCE_KEY.test(key) ? "[REDACTED]" : sanitize(child, depth + 1);
      }
      return output;
    }
    return `[UNSUPPORTED_${typeof input}]`;
  };
  return Object.freeze((sanitize(value ?? {}, 0) as Record<string, unknown>));
}

function runtimeTraceHealth(dbPath: string, env: Record<string, string | undefined>): RuntimeTraceHealth {
  if (!existsSync(dbPath)) return { status: "BLOCKED", reason: "DATABASE_ABSENT", evidence: { path: dbPath } };
  let db: DatabaseSync | undefined;
  try {
    guardDiagnosticPath({ env, path: dbPath, readonly: true });
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_trace_events'").get();
    if (table === undefined) return { status: "BLOCKED", reason: "RUNTIME_TRACE_TABLE_MISSING", evidence: { path: dbPath } };
    const count = Number((db.prepare("SELECT COUNT(*) AS count FROM runtime_trace_events").get() as { count?: unknown } | undefined)?.count ?? 0);
    const latest = db.prepare("SELECT event_id,trace_id,component_id,operation,status,created_at FROM runtime_trace_events ORDER BY id DESC LIMIT 1").get() as Record<string, unknown> | undefined;
    return { status: "PASS", reason: count === 0 ? "RUNTIME_TRACE_TABLE_READABLE_NO_EVENTS" : "RUNTIME_TRACE_TABLE_READABLE", evidence: { path: dbPath, eventCount: count, latestEvent: latest ?? null } };
  } catch (error) {
    return { status: "FAIL", reason: "RUNTIME_TRACE_READ_FAILED", evidence: { path: dbPath, errorType: error instanceof Error ? error.name : "UNKNOWN" } };
  } finally {
    try { db?.close(); } catch { /* diagnostics must not mask the result */ }
  }
}

function defaultIdentities(uiPath: string | undefined, root: string, env: Record<string, string | undefined>, pid: number): DatabaseIdentity[] {
  const primaryPath = dbPathFromEnv(env, root);
  const legacyPaths = ["data/blackbird-bae.sqlite"];
  const result: DatabaseIdentity[] = [
    uiPath === undefined
      ? inspectDatabaseIdentity({ componentId: "ui", env, envKey: "BLACKBIRD_DB", cwd: root, primaryPath, expectedSchemaVersion: SCHEMA_VERSION, pid, readOnly: true, legacyPaths, config: { root, readOnly: true, dbResolution: "BLACKBIRD_DB-or-default" } })
      : inspectDatabaseIdentity({ componentId: "ui", configuredPath: uiPath, cwd: root, primaryPath, pathSource: "injected", expectedSchemaVersion: SCHEMA_VERSION, pid, readOnly: true, env, legacyPaths, config: { root, readOnly: true, dbResolution: "ui.options.dbPath" } }),
    ...["lite", "mcp", "codex-hooks", "maintenance"].map((componentId) => inspectDatabaseIdentity({ componentId, env, envKey: "BLACKBIRD_DB", cwd: root, primaryPath, expectedSchemaVersion: SCHEMA_VERSION, pid, readOnly: true, legacyPaths, config: { root, readOnly: true, dbResolution: "BLACKBIRD_DB-or-default" } })),
  ];
  const baePath = env.BLACKBIRD_BAE_DB?.trim();
  result.push(baePath === undefined
    ? inspectDatabaseIdentity({ componentId: "bae", env, envKey: "BLACKBIRD_DB", cwd: root, primaryPath, expectedSchemaVersion: SCHEMA_VERSION, pid, readOnly: true, legacyPaths, config: { root, readOnly: true, dbResolution: "BLACKBIRD_DB-primary-default" } })
    : inspectDatabaseIdentity({ componentId: "bae", configuredPath: baePath, cwd: root, primaryPath, pathSource: "explicit", expectedSchemaVersion: SCHEMA_VERSION, pid, readOnly: true, env, legacyPaths, config: { root, readOnly: true, dbResolution: "BLACKBIRD_BAE_DB" } }));
  return result;
}

export function runGuidedDiagnostics(options: GuidedDiagnosticsOptions = {}): GuidedDiagnosticsReport {
  const env = options.env ?? process.env;
  const root = resolve(options.root ?? process.cwd());
  const dbPath = resolve(options.dbPath ?? dbPathFromEnv(env, root));
  const identities = options.identities === undefined ? defaultIdentities(dbPath, root, env, options.pid ?? process.pid) : [...options.identities];
  const databaseComparison = compareDatabaseIdentities(identities);
  const primary = identities.find((identity) => identity.componentId === "mcp") ?? identities[0];
  const primaryStatus = primary?.status ?? "UNKNOWN";
  const registryIssues = validateComponentRegistry(root);
  const matrixRows = buildIntegrationMatrix({ root }).length;
  const runtimeTrace = runtimeTraceHealth(primary?.databasePath ?? dbPath, env);
  const checks: DiagnosticCheck[] = [
    { id: "core.health", label: "Core health", status: primaryStatus, reason: primary === undefined ? "PRIMARY_IDENTITY_UNAVAILABLE" : primary.reason, evidence: primary === undefined ? {} : { databasePath: primary.databasePath, schemaVersion: primary.schemaVersion, integrity: primary.integrity } },
    { id: "database.identity", label: "Database identity", status: databaseComparison.status, reason: databaseComparison.conflicts.length === 0 ? "DATABASE_IDENTITIES_COMPARED" : databaseComparison.conflicts.join(","), evidence: { sameCanonicalPath: databaseComparison.sameCanonicalPath, sameSchemaVersion: databaseComparison.sameSchemaVersion, conflicts: databaseComparison.conflicts } },
    { id: "migration.status", label: "Migration status", status: primaryStatus, reason: primary?.lastMigration === null || primary === undefined ? "MIGRATION_STATUS_UNAVAILABLE" : primary.lastMigration.version === SCHEMA_VERSION ? "SCHEMA_CURRENT" : "SCHEMA_VERSION_MISMATCH", evidence: { schemaVersion: primary?.schemaVersion ?? null, requiredSchemaVersion: SCHEMA_VERSION, lastMigration: primary?.lastMigration ?? null } },
    { id: "component.registry", label: "Component Registry integrity", status: registryIssues.length === 0 ? "PASS" : "FAIL", reason: registryIssues.length === 0 ? "REGISTRY_VALIDATED" : "REGISTRY_VALIDATION_ISSUES", evidence: { issueCount: registryIssues.length, matrixRows } },
    { id: "runtime.trace", label: "Runtime Trace health", status: runtimeTrace.status, reason: runtimeTrace.reason, evidence: runtimeTrace.evidence },
    probe("mcp.connectivity", "MCP connectivity", options.mcp, { status: "UNKNOWN", reason: "MCP_LIVE_CONNECTIVITY_NOT_PROBED" }),
    probe("bae.provider", "BAE provider availability", options.baeProvider, { status: "UNKNOWN", reason: "PROVIDER_AVAILABILITY_IS_NOT_INFERENCE" }),
    probe("codex.hooks", "Codex hook configuration/runtime", options.codexHooks, { status: "UNKNOWN", reason: "HOOK_TRUST_AND_RUNTIME_NOT_OBSERVED" }),
    probe("project.isolation", "Project isolation", options.projectIsolation, { status: "UNKNOWN", reason: "PROJECT_ISOLATION_REQUIRES_RUNTIME_EVIDENCE" }),
    { id: "storage.integrity", label: "Storage integrity", status: primary?.integrity.quickCheck === "ok" && primary.integrity.integrityCheck === "ok" && primary.integrity.foreignKeyViolations === 0 ? "PASS" : primary === undefined ? "UNKNOWN" : primary.status === "FAIL" ? "FAIL" : "BLOCKED", reason: primary === undefined ? "PRIMARY_IDENTITY_UNAVAILABLE" : primary.status === "PASS" ? "READ_ONLY_INTEGRITY_CHECKS_PASSED" : primary.reason, evidence: { integrity: primary?.integrity ?? null } },
  ];
  return { generatedAt: new Date().toISOString(), readOnly: true, databaseComparison, identities, checks, runtimeTrace, registryIssues, matrixRows };
}

export function formatGuidedDiagnostics(report: GuidedDiagnosticsReport): string {
  const lines = [`generated_at: ${report.generatedAt}`, "read_only: true", `database_identity: ${report.databaseComparison.status}`, ""];
  for (const check of report.checks) lines.push(`${check.id}: ${check.status} reason=${check.reason}`);
  return `${lines.join("\n")}\n`;
}
