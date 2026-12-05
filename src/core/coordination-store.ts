import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { BlackBirdError, dbPathFromEnv, openStore, SCHEMA_VERSION, type Store } from "./store.ts";
import type { ObservabilityRuntime } from "./observability-runtime.ts";

export interface CoordinationStore {
  db: Store["db"];
  path: string;
  isOpen(): boolean;
  close(): void;
}

export interface OpenCoordinationStoreOptions {
  /** Environment bag used by tests and embedders. */
  env?: Record<string, string | undefined> | undefined;
  /** Base directory for relative paths. */
  cwd?: string | undefined;
  /** Connection-local SQLite lock wait. */
  busyTimeoutMs?: number | undefined;
  /** Optional fail-open telemetry for the real coordination-store open boundary. */
  observability?: ObservabilityRuntime;
}

const REQUIRED_TABLES = [
  "coordination_projects",
  "coordination_sessions",
  "coordination_tasks",
  "coordination_events",
  "coordination_claims",
  "coordination_handoffs",
] as const;

function canonicalPath(value: string, cwd: string): string {
  const absolute = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
  try { return realpathSync.native(absolute); } catch { return absolute; }
}

function resolveCoordinationPaths(options: OpenCoordinationStoreOptions): {
  primary: string;
  cwd: string;
  env: Record<string, string | undefined>;
} {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const primary = canonicalPath(dbPathFromEnv(env, cwd), cwd);
  return { primary, cwd, env };
}

function hasTable(db: Store["db"], name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function assertPrimaryCoordinationSchema(db: Store["db"], path: string): void {
  const missing = REQUIRED_TABLES.filter((table) => !hasTable(db, table));
  const versionRow = hasTable(db, "schema_migrations")
    ? db.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version?: unknown } | undefined
    : undefined;
  if (Number(versionRow?.version) !== SCHEMA_VERSION || missing.length > 0) {
    throw new BlackBirdError(
      "COORDINATION_SCHEMA_REQUIRED",
      "the primary database is current but its coordination schema is incomplete",
      { path, required: SCHEMA_VERSION, recorded: versionRow?.version ?? null, ...(missing.length > 0 ? { missing } : {}) },
    );
  }
}

/**
 * Open a second connection to the primary database after its owner has applied
 * migrations. Workspace coordination has no separate database or bootstrap
 * path; opening it never creates a missing database or applies migrations.
 */
export function openCoordinationStore(options: OpenCoordinationStoreOptions = {}): CoordinationStore {
  const resolved = resolveCoordinationPaths(options);
  const span = options.observability?.startSpan("coordination.store.open", { attributes: { component: "coordination", operation: "store_open" } });
  let store: Store | undefined;
  try {
    if (!existsSync(resolved.primary)) {
      throw new BlackBirdError("COORDINATION_STORE_UNAVAILABLE", "the primary database does not exist; run the normal BBDB migration before using coordination", {
        primary_path: resolved.primary,
      });
    }
    // This is always a second handle to an existing migrated primary. Do not
    // renegotiate journal mode from hook/MCP callers; the database owner has
    // already established WAL and concurrent PRAGMA writers can stall hooks.
    store = openStore({ path: resolved.primary, env: resolved.env, cwd: resolved.cwd, schemaCheck: "skip", busyTimeoutMs: options.busyTimeoutMs, configureJournal: false });
    assertPrimaryCoordinationSchema(store.db, resolved.primary);
    span?.setAttributes({ result_status: "OK" });
    span?.end("OK");
    return store;
  } catch (error) {
    span?.recordError(error, error instanceof BlackBirdError ? error.code : "COORDINATION_STORE_UNAVAILABLE");
    span?.end("ERROR");
    if (store !== undefined && store.isOpen()) store.close();
    if (error instanceof BlackBirdError) throw error;
    throw new BlackBirdError("COORDINATION_STORE_UNAVAILABLE", `unable to open the primary coordination tables: ${String(error)}`, {
      primary_path: resolved.primary,
    });
  }
}

export { assertPrimaryCoordinationSchema };
