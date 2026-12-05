import { DatabaseSync } from "node:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { dbPathFromEnv, DEFAULT_DB_PATH, DB_ENV_VAR, MIGRATIONS, SCHEMA_VERSION } from "./store.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export const DATABASE_IDENTITY_STATUSES = ["PASS", "FAIL", "BLOCKED", "UNKNOWN", "NOT_APPLICABLE"] as const;
export type DatabaseIdentityStatus = (typeof DATABASE_IDENTITY_STATUSES)[number];

export type DatabasePathSource = "explicit" | "environment" | "default" | "injected";

export interface DatabaseIdentityOptions {
  componentId: string;
  /** Explicit path selected by the caller (for example a BAE sidecar). */
  configuredPath?: string;
  /** Environment bag is injectable so tests never inspect the host process. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Environment variable carrying this component's database path. */
  envKey?: string;
  /** Optional primary path used to classify legacy sidecars. */
  primaryPath?: string;
  legacyPaths?: readonly string[];
  expectedSchemaVersion?: number;
  pid?: number;
  readOnly?: boolean;
  /** Use this when a process has already resolved a path and no env/default is appropriate. */
  pathSource?: Extract<DatabasePathSource, "injected">;
  /** Bounded, non-secret configuration values to display in diagnostics. */
  config?: Readonly<Record<string, string | number | boolean | null | undefined>>;
}

export interface DatabaseIntegrity {
  quickCheck: string | null;
  integrityCheck: string | null;
  foreignKeyViolations: number | null;
}

export interface LegacyStorageInfo {
  detected: boolean;
  path: string | null;
  reason: "PRIMARY_PATH" | "KNOWN_LEGACY_PATH" | "NONE" | "UNKNOWN";
}

export interface DatabaseIdentity {
  componentId: string;
  status: DatabaseIdentityStatus;
  reason: string;
  databasePath: string;
  canonicalPath: string | null;
  configuredPath: string | null;
  pathSource: DatabasePathSource;
  schemaVersion: number | null;
  lastMigration: { version: number; name: string | null } | null;
  requiredSchemaVersion: number | null;
  integrity: DatabaseIntegrity;
  readOnly: boolean;
  pid: number | null;
  exists: boolean;
  legacyStorage: LegacyStorageInfo;
  config: Readonly<Record<string, string | number | boolean | null>>;
  warnings: readonly string[];
}

export interface DatabaseIdentityComparison {
  status: DatabaseIdentityStatus;
  sameCanonicalPath: boolean | null;
  sameSchemaVersion: boolean | null;
  identities: readonly DatabaseIdentity[];
  conflicts: readonly string[];
  warnings: readonly string[];
}

function absolutePath(raw: string, cwd: string): string {
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
}

function canonicalPath(path: string): string | null {
  if (!existsSync(path)) return null;
  try { return realpathSync.native(path); } catch { try { return realpathSync(path); } catch { return null; } }
}

function safeConfig(config: DatabaseIdentityOptions["config"]): Readonly<Record<string, string | number | boolean | null>> {
  const output: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (value === undefined) continue;
    if (/(token|secret|password|key|credential|auth|bearer|database[_-]?url|connection[_-]?string|cookie|jwt)/iu.test(key)) output[key] = "[REDACTED]";
    else if (typeof value === "string") output[key] = value.length > 200 ? `${value.slice(0, 200)}...` : value;
    else output[key] = value;
  }
  return Object.freeze(output);
}

function resolvePath(options: DatabaseIdentityOptions): { path: string; configured: string | null; source: DatabasePathSource } {
  const cwd = options.cwd ?? process.cwd();
  if (options.configuredPath !== undefined && options.configuredPath.trim() !== "") {
    return { path: absolutePath(options.configuredPath.trim(), cwd), configured: options.configuredPath.trim(), source: options.pathSource ?? "explicit" };
  }
  const env = options.env ?? process.env;
  const envKey = options.envKey ?? DB_ENV_VAR;
  const configured = env[envKey];
  if (configured !== undefined && configured.trim() !== "") return { path: absolutePath(configured.trim(), cwd), configured: configured.trim(), source: "environment" };
  if (envKey === DB_ENV_VAR) return { path: dbPathFromEnv(env, cwd), configured: null, source: "default" };
  return { path: absolutePath(DEFAULT_DB_PATH, cwd), configured: null, source: "default" };
}

function classifyLegacy(path: string, options: DatabaseIdentityOptions): LegacyStorageInfo {
  const canonical = canonicalPath(path);
  const primary = options.primaryPath === undefined ? null : canonicalPath(absolutePath(options.primaryPath, options.cwd ?? process.cwd())) ?? absolutePath(options.primaryPath, options.cwd ?? process.cwd());
  if (primary !== null && canonical !== null && primary === canonical) return { detected: false, path: null, reason: "PRIMARY_PATH" };
  const known = (options.legacyPaths ?? []).map((item) => canonicalPath(absolutePath(item, options.cwd ?? process.cwd())) ?? absolutePath(item, options.cwd ?? process.cwd()));
  if (known.some((item) => item === (canonical ?? path))) return { detected: true, path, reason: "KNOWN_LEGACY_PATH" };
  return { detected: false, path: null, reason: options.legacyPaths === undefined ? "UNKNOWN" : "NONE" };
}

function result(options: DatabaseIdentityOptions, resolved: ReturnType<typeof resolvePath>, fields: Partial<DatabaseIdentity>): DatabaseIdentity {
  return {
    componentId: options.componentId,
    status: "UNKNOWN",
    reason: "not inspected",
    databasePath: resolved.path,
    canonicalPath: canonicalPath(resolved.path),
    configuredPath: resolved.configured,
    pathSource: resolved.source,
    schemaVersion: null,
    lastMigration: null,
    requiredSchemaVersion: options.expectedSchemaVersion ?? SCHEMA_VERSION,
    integrity: { quickCheck: null, integrityCheck: null, foreignKeyViolations: null },
    readOnly: options.readOnly ?? true,
    pid: options.pid ?? process.pid,
    exists: existsSync(resolved.path),
    legacyStorage: classifyLegacy(resolved.path, options),
    config: safeConfig(options.config),
    warnings: [],
    ...fields,
  };
}

/** Inspect a database without creating files, tables, migrations or writes. */
export function inspectDatabaseIdentity(options: DatabaseIdentityOptions): DatabaseIdentity {
  if (options.componentId.trim() === "") throw new Error("componentId is required");
  const resolved = resolvePath(options);
  let identity = result(options, resolved, {});
  try {
    guardDiagnosticPath({ env: options.env ?? process.env, path: resolved.path, readonly: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "DIAGNOSTIC_PATH_REJECTED";
    return { ...identity, status: "BLOCKED", reason, warnings: [reason] };
  }
  if (!existsSync(resolved.path)) return { ...identity, status: "BLOCKED", reason: "DATABASE_ABSENT" };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(resolved.path, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    const quick = String((db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined)?.quick_check ?? "unknown");
    const integrity = String((db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined)?.integrity_check ?? "unknown");
    const fkRows = db.prepare("PRAGMA foreign_key_check").all();
    // The durable table intentionally stores only version/applied_at. Resolve
    // the human-readable migration name from this build's append-only list.
    const migrations = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<Record<string, unknown>>;
    const validVersions = migrations.map((row) => {
      const version = Number(row.version);
      return { version, name: MIGRATIONS.find((migration) => migration.version === version)?.name ?? null };
    }).filter((row) => Number.isFinite(row.version));
    const current = validVersions.length === 0 ? null : validVersions[validVersions.length - 1];
    identity = result(options, resolved, {
      exists: true,
      canonicalPath: canonicalPath(resolved.path),
      schemaVersion: current?.version ?? null,
      lastMigration: current === undefined ? null : current,
      integrity: { quickCheck: quick, integrityCheck: integrity, foreignKeyViolations: fkRows.length },
    });
    const expected = identity.requiredSchemaVersion;
    if (quick !== "ok" || integrity !== "ok" || fkRows.length > 0) return { ...identity, status: "FAIL", reason: "INTEGRITY_CHECK_FAILED" };
    if (current === null) return { ...identity, status: "BLOCKED", reason: "SCHEMA_MIGRATIONS_MISSING" };
    if (expected !== null && current.version !== expected) return { ...identity, status: "BLOCKED", reason: current.version < expected ? "SCHEMA_OUTDATED" : "SCHEMA_NEWER_THAN_RUNTIME" };
    return { ...identity, status: "PASS", reason: "READ_ONLY_IDENTITY_CHECK_PASSED" };
  } catch (error) {
    const reason = error instanceof Error ? error.name : "DATABASE_INSPECTION_FAILED";
    return { ...identity, status: "BLOCKED", reason, warnings: [`${reason}: read-only inspection failed`] };
  } finally {
    try { db?.close(); } catch { /* diagnostics must not mask the result */ }
  }
}

export function compareDatabaseIdentities(identities: readonly DatabaseIdentity[]): DatabaseIdentityComparison {
  if (identities.length === 0) return { status: "NOT_APPLICABLE", sameCanonicalPath: null, sameSchemaVersion: null, identities, conflicts: [], warnings: [] };
  const paths = identities.map((identity) => identity.canonicalPath ?? identity.databasePath);
  const schemas = identities.map((identity) => identity.schemaVersion);
  const sameCanonicalPath = paths.every((path) => path === paths[0]);
  const sameSchemaVersion = schemas.every((version) => version === schemas[0]);
  const conflicts: string[] = [];
  if (!sameCanonicalPath) conflicts.push("DATABASE_PATH_MISMATCH");
  if (!sameSchemaVersion) conflicts.push("SCHEMA_VERSION_MISMATCH");
  const unhealthy = identities.some((identity) => identity.status === "FAIL" || identity.status === "BLOCKED");
  const status: DatabaseIdentityStatus = conflicts.length > 0 ? "FAIL" : unhealthy ? "BLOCKED" : identities.every((identity) => identity.status === "PASS") ? "PASS" : "UNKNOWN";
  return { status, sameCanonicalPath, sameSchemaVersion, identities, conflicts, warnings: identities.flatMap((identity) => identity.warnings) };
}
