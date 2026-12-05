import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { ensureCoordinationControlPlaneSchema } from "./coordination-schema.ts";
import { assertTestDatabasePathAllowed, BlackBirdError, dbPathFromEnv } from "./store.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export interface CoordinationPlaneStore {
  db: DatabaseSync;
  path: string;
  isOpen(): boolean;
  close(): void;
}

export interface OpenCoordinationPlaneStoreOptions {
  env?: Record<string, string | undefined> | undefined;
  cwd?: string | undefined;
  busyTimeoutMs?: number | undefined;
}

interface ResolvedPaths {
  coordination: string;
  primary: string;
}

function normalizedPath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLocaleLowerCase("en-US") : absolute;
}

function canonicalIfPossible(path: string): string {
  let candidate = resolve(path);
  const visited = new Set<string>();
  for (let depth = 0; depth < 40; depth++) {
    try {
      return realpathSync.native(candidate);
    } catch {
      const key = normalizedPath(candidate);
      if (visited.has(key)) return candidate;
      visited.add(key);

      let parent: string;
      try {
        parent = realpathSync.native(dirname(candidate));
      } catch {
        parent = resolve(dirname(candidate));
      }
      const leaf = resolve(parent, basename(candidate));
      try {
        const stat = lstatSync(leaf);
        if (!stat.isSymbolicLink()) return leaf;
        const target = readlinkSync(leaf);
        candidate = isAbsolute(target) ? resolve(target) : resolve(dirname(leaf), target);
      } catch {
        return leaf;
      }
    }
  }
  return candidate;
}

function sameFile(left: string, right: string): boolean {
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino !== 0n && a.ino === b.ino;
  } catch {
    return false;
  }
}

function resolvePaths(options: OpenCoordinationPlaneStoreOptions): ResolvedPaths {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const configured = env["BLACKBIRD_COORDINATION_DB"];
  if (configured === undefined || configured.trim() === "") {
    throw new BlackBirdError(
      "COORDINATION_DB_NOT_CONFIGURED",
      "BLACKBIRD_COORDINATION_DB must name a separate coordination database",
    );
  }
  if (configured.includes("\0") || configured.trim() === ":memory:") {
    throw new BlackBirdError("COORDINATION_DB_NOT_CONFIGURED", "BLACKBIRD_COORDINATION_DB must be a filesystem path");
  }

  const rawCoordination = configured.trim();
  const coordination = isAbsolute(rawCoordination) ? resolve(rawCoordination) : resolve(cwd, rawCoordination);
  const primary = dbPathFromEnv(env, cwd);
  const canonicalCoordination = canonicalIfPossible(coordination);
  const canonicalPrimary = canonicalIfPossible(primary);
  guardDiagnosticPath({ env, path: coordination });
  if (normalizedPath(coordination) === normalizedPath(primary)
    || normalizedPath(canonicalCoordination) === normalizedPath(canonicalPrimary)
    || sameFile(coordination, primary)) {
    throw new BlackBirdError(
      "COORDINATION_DB_MUST_BE_SEPARATE",
      "BLACKBIRD_COORDINATION_DB resolves to the primary BLACKBIRD_DB file",
      { coordination_path: coordination, primary_path: primary },
    );
  }
  return { coordination, primary };
}

function busyTimeout(options: OpenCoordinationPlaneStoreOptions): number {
  const value = options.busyTimeoutMs;
  if (typeof value !== "number" || !Number.isFinite(value)) return 5_000;
  return Math.max(0, Math.min(5_000, Math.trunc(value)));
}

function rollback(db: DatabaseSync): void {
  try { db.exec("ROLLBACK"); } catch { /* preserve the initialization error */ }
}

export function openCoordinationPlaneStore(options: OpenCoordinationPlaneStoreOptions = {}): CoordinationPlaneStore {
  const paths = resolvePaths(options);
  assertTestDatabasePathAllowed(paths.coordination, options.env ?? process.env);
  const timeout = busyTimeout(options);
  let db: DatabaseSync | undefined;

  try {
    if (existsSync(paths.coordination) && !statSync(paths.coordination).isFile()) {
      throw new Error("coordination path is not a regular file");
    }
    db = new DatabaseSync(paths.coordination);

    if (sameFile(paths.coordination, paths.primary)) {
      throw new BlackBirdError(
        "COORDINATION_DB_MUST_BE_SEPARATE",
        "BLACKBIRD_COORDINATION_DB resolves to the primary BLACKBIRD_DB file",
        { coordination_path: paths.coordination, primary_path: paths.primary },
      );
    }

    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    const journal = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: unknown } | undefined;
    if (String(journal?.journal_mode ?? "").toLowerCase() !== "wal") {
      throw new Error("coordination database does not support WAL mode");
    }
    db.exec("PRAGMA synchronous = FULL");
    if (Number((db.prepare("PRAGMA synchronous").get() as { synchronous?: unknown } | undefined)?.synchronous) !== 2) {
      throw new Error("coordination database does not support FULL synchronous commits");
    }
    db.exec("PRAGMA foreign_keys = ON");
    if (Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: unknown } | undefined)?.foreign_keys) !== 1) {
      throw new Error("SQLite foreign-key enforcement is unavailable");
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      ensureCoordinationControlPlaneSchema(db);
      db.exec("COMMIT");
    } catch (error) {
      rollback(db);
      throw error;
    }

    let open = true;
    return {
      db,
      path: canonicalIfPossible(paths.coordination),
      isOpen: () => open,
      close(): void {
        if (!open) return;
        db!.close();
        open = false;
      },
    };
  } catch (error) {
    if (db !== undefined) {
      try { db.close(); } catch { /* retain the original failure */ }
    }
    if (error instanceof BlackBirdError) throw error;
    throw new BlackBirdError(
      "COORDINATION_STORE_UNAVAILABLE",
      `coordination storage could not be opened or initialized: ${error instanceof Error ? error.message : String(error)}`,
      { coordination_path: paths.coordination },
    );
  }
}
