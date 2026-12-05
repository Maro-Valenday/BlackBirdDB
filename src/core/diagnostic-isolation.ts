import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export const DIAGNOSTIC_MODE_ENV = "BBDB_DIAGNOSTIC_MODE";
export const DIAGNOSTIC_ROOT_ENV = "BBDB_DIAGNOSTIC_ROOT";
export const DIAGNOSTIC_PRODUCTION_DB_ENV = "BBDB_DIAGNOSTIC_PRODUCTION_DB";
export const DIAGNOSTIC_EXTRA_ROOTS_ENV = "BBDB_DIAGNOSTIC_EXTRA_ROOTS";
export const DIAGNOSTIC_ALLOW_WRITES_ENV = "BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES";
export const DIAGNOSTIC_ALLOW_INJECTED_OPENERS_ENV = "BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS";
export const DIAGNOSTIC_LOG_ENV = "BBDB_DIAGNOSTIC_LOG_BLOCKS";

export interface DiagnosticPathOptions {
  env?: Record<string, string | undefined>;
  path?: string;
  readonly?: boolean;
}

export interface DiagnosticPathResult {
  path: string;
  root: string;
  production: string;
  readonly: boolean;
}

function configuredRoots(env: Record<string, string | undefined>, primary: string): string[] {
  const harnessRoot = env["BBDB_TEST_ROOT"]?.trim();
  const extrasEnabled = harnessRoot === undefined
    || resolve(harnessRoot).toLowerCase() === resolve(primary).toLowerCase();
  if (!extrasEnabled) return [primary];
  const extra = (env[DIAGNOSTIC_EXTRA_ROOTS_ENV] ?? "")
    .split(/[;\r\n]+/u)
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return [primary, ...extra];
}

export function diagnosticModeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const mode = env[DIAGNOSTIC_MODE_ENV]?.trim().toLowerCase();
  // A partial profile must never silently fall back to the repository default.
  // Treat every profile marker as active so the next guard fails closed.
  const markers = (env[DIAGNOSTIC_ROOT_ENV]?.trim() ?? "") !== ""
    || (env[DIAGNOSTIC_PRODUCTION_DB_ENV]?.trim() ?? "") !== "";
  return mode === "true" || (mode !== "false" && ((mode ?? "") !== "" || markers)) || markers;
}

export function diagnosticWritesAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return diagnosticModeEnabled(env) && ["1", "true", "on", "yes"].includes((env[DIAGNOSTIC_ALLOW_WRITES_ENV] ?? "").trim().toLowerCase());
}

export function diagnosticInjectedOpenersAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return diagnosticModeEnabled(env) && ["1", "true", "on", "yes"].includes((env[DIAGNOSTIC_ALLOW_INJECTED_OPENERS_ENV] ?? "").trim().toLowerCase());
}

function blocked(env: Record<string, string | undefined>, code: string, path?: string): never {
  if (env[DIAGNOSTIC_LOG_ENV]?.trim().toLowerCase() === "true") {
    const suffix = path === undefined ? "" : ` path=${path}`;
    try { process.stderr.write(`[BBDB_DIAGNOSTIC_GUARD] ${code}${suffix}\n`); } catch { /* preserve the guard */ }
  }
  throw new Error(code);
}

function canonicalNearest(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error("DIAGNOSTIC_PATH_UNKNOWN");
    suffix.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync.native(current), ...suffix);
}

function identity(path: string): { dev: number; ino: number } | null {
  try { const value = statSync(path); return { dev: Number(value.dev), ino: Number(value.ino) }; } catch { return null; }
}

function hasReparseEscape(path: string, root: string): boolean {
  let current = resolve(path);
  const boundary = resolve(root).toLowerCase();
  while (current.toLowerCase().startsWith(boundary)) {
    try { if (lstatSync(current).isSymbolicLink()) return true; } catch { /* missing leaf is handled by canonicalNearest */ }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export function guardDiagnosticPath(options: DiagnosticPathOptions = {}): DiagnosticPathResult | null {
  const env = options.env ?? process.env;
  if (!diagnosticModeEnabled(env)) return null;
  const rawRoot = env[DIAGNOSTIC_ROOT_ENV]?.trim();
  const rawProduction = env[DIAGNOSTIC_PRODUCTION_DB_ENV]?.trim();
  const rawPath = options.path?.trim();
  if (!rawRoot || !rawProduction || !rawPath) blocked(env, "DIAGNOSTIC_PROFILE_INCOMPLETE", options.path);
  if (!existsSync(rawRoot)) blocked(env, "DIAGNOSTIC_ROOT_UNKNOWN", rawRoot);
  const root = canonicalNearest(rawRoot);
  const production = canonicalNearest(rawProduction);
  if (rawPath === ":memory:") return { path: rawPath, root, production, readonly: options.readonly === true };
  const target = canonicalNearest(rawPath);
  const roots = configuredRoots(env, rawRoot).map((item) => canonicalNearest(item));
  if (hasReparseEscape(rawRoot, root) || roots.some((allowed) => hasReparseEscape(rawPath, allowed))) blocked(env, "DIAGNOSTIC_REPARSE_ESCAPE", rawPath);
  const insideAllowedRoot = roots.some((allowed) => {
    const prefix = allowed.toLowerCase().replace(/[\\/]+$/u, "") + "\\";
    return target.toLowerCase() === allowed.toLowerCase() || target.toLowerCase().startsWith(prefix);
  });
  if (!insideAllowedRoot) blocked(env, "DIAGNOSTIC_PATH_OUTSIDE_ROOT", rawPath);
  if (target.toLowerCase() === production.toLowerCase()) blocked(env, "DIAGNOSTIC_PRODUCTION_PATH", rawPath);
  const targetIdentity = identity(rawPath);
  const productionIdentity = identity(rawProduction);
  if (targetIdentity !== null && productionIdentity !== null
    && targetIdentity.dev > 0 && targetIdentity.ino > 0 && productionIdentity.dev > 0 && productionIdentity.ino > 0
    && targetIdentity.dev === productionIdentity.dev && targetIdentity.ino === productionIdentity.ino) blocked(env, "DIAGNOSTIC_PRODUCTION_IDENTITY", rawPath);
  return { path: target, root, production, readonly: options.readonly === true };
}

export function setDiagnosticReadOnly(db: { exec(sql: string): unknown }, readonly: boolean): void {
  if (readonly) db.exec("PRAGMA query_only = ON");
}
