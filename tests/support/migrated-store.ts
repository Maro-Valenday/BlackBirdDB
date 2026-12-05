/**
 * Test-only constructor for a database that is ALREADY at this build's schema.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `openStore()` used to migrate whatever file it was handed:
 *
 *     if (!readonly && options.migrate !== false) { migrate(db); }
 *
 * The option DEFAULTED TO TRUE, so ordinary runtime - MCP startup, plugin
 * startup, any embedder calling `openStore({ path })` - performed schema DDL as
 * a side effect of merely opening a file. On this host that is not a
 * hypothetical: a running process applied migration v4 to the live
 * `data/blackbird.db` at 2026-10-05T15:58:26.979Z, roughly 24 minutes after the
 * migration code appeared, with nobody asking for a migration.
 *
 * `openStore()` no longer has that capability at all (TASK.md 2/5). It now only
 * CHECKS, via `assertSchemaReady`, and refuses with a named code. Which means
 * every test that builds a fixture from an empty file has to say explicitly
 * "give me a current schema" instead of getting one by accident - and that is
 * what this file is for.
 *
 * THE BOUNDARY THIS PRESERVES
 * ---------------------------
 * There are exactly two ways to obtain a current schema, and this helper is the
 * second one, outside runtime:
 *
 *   1. `node scripts/migrate.ts --db <path> --backup <path>` - the shipped
 *      command, the one production entry point (TASK.md 4/12).
 *   2. This helper - TESTS ONLY, never imported from `src/`.
 *
 * `openMigratedStore()` reaches `migrate()` through `schemaCheck: "skip"`, which
 * disables a CHECK and performs NO DDL by itself. That ordering matters: the
 * store is opened first (proving `openStore` still refuses to migrate), then the
 * migration library is invoked explicitly, exactly as the CLI does. So even a
 * mistaken production caller of `schemaCheck: "skip"` cannot change a schema -
 * the option is a way to stop noticing a bad file, never a way to fix one
 * (TASK.md 5: "do not rely on convention alone").
 *
 * If a fixture genuinely needs an UNMIGRATED file, open it with
 * `openStore({ ..., schemaCheck: "skip" })` directly and assert that. That is a
 * deliberate statement about the file, which is why it is not folded into this
 * helper.
 */

import { migrate, openStore, MIGRATIONS, type MigrationResult, type OpenStoreOptions, type Store } from "../../src/core/store.ts";
import { MemoryAcquisitionLedger } from "../../src/memory-brain/acquisition-event.ts";
import { BaeMemoryOutbox } from "../../src/core/bae-memory-outbox.ts";

/**
 * Test-only provisioning for the optional Dual Brain runtime tables. These
 * tables are deliberately not part of schema version 19 yet; production
 * hosts use the no-DDL readiness mode and an approved migration path.
 */
export function provisionMemoryBrainRuntimeSchema(store: Store): void {
  new MemoryAcquisitionLedger(store.db);
  new BaeMemoryOutbox(store.db);
}

/**
 * Open `options.path` and bring it to `SCHEMA_VERSION` using the migration
 * library - the same call `scripts/migrate.ts` makes, minus the backup, which a
 * throwaway test fixture does not need.
 *
 * @param options Anything `openStore` accepts. `schemaCheck` is overridden to
 *                `"skip"`; passing your own value is ignored, because a test
 *                that needs to skip the check is asking for an unmigrated file
 *                and should call `openStore` directly instead.
 * @returns An open {@link Store} whose schema is current.
 * @throws If `readonly` is set: a read-only handle cannot migrate, and silently
 *         handing back an unmigrated store under this function's name would be
 *         a false success. Use `openStore({ readonly: true })` on a file that
 *         is already current.
 */
export function openMigratedStore(options: OpenStoreOptions = {}): Store {
  if (options.readonly === true) {
    throw new Error(
      "openMigratedStore(): cannot migrate a readonly store. A read-only handle " +
        "performs no DDL, so the file would be returned unmigrated under a name that " +
        "promises otherwise. Open an already-current file with openStore({ readonly: true }).",
    );
  }
  const store = openStore({ ...options, schemaCheck: "skip" });
  try {
    migrate(store.db);
  } catch (error) {
    // Do not leak the handle: a fixture that failed mid-construction would hold
    // the file (and its -wal/-shm) open, and on Windows that turns cleanup into
    // an EPERM failure that masks the real error.
    try {
      store.close();
    } catch {
      // The original error is the one worth reporting.
    }
    throw error;
  }
  return store;
}

/** Build a historical fixture without pretending that it is current. */
export function openMigratedStoreAtVersion(version: number, options: OpenStoreOptions = {}): Store {
  if (!Number.isInteger(version) || version < 1 || version > MIGRATIONS.length) {
    throw new RangeError(`openMigratedStoreAtVersion(): unsupported version ${String(version)}`);
  }
  if (options.readonly === true) throw new Error("openMigratedStoreAtVersion(): readonly fixtures cannot be migrated");
  const store = openStore({ ...options, schemaCheck: "skip" });
  try {
    store.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const migration of MIGRATIONS.slice(0, version)) {
      migration.up(store.db);
      store.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
    }
    return store;
  } catch (error) {
    store.close();
    throw error;
  }
}

/**
 * Same construction as {@link openMigratedStore}, but returns the migration
 * report alongside the store.
 *
 * Use this when a test needs to assert on what the migration actually did -
 * `applied` for a fresh file, `alreadyApplied` with every version listed and
 * `applied` empty when the file was already current.
 */
export function openMigratedStoreWithReport(options: OpenStoreOptions = {}): {
  store: Store;
  migration: MigrationResult;
} {
  const store = openStore({ ...options, schemaCheck: "skip" });
  try {
    const migration = migrate(store.db);
    return { store, migration };
  } catch (error) {
    try {
      store.close();
    } catch {
      // See openMigratedStore.
    }
    throw error;
  }
}
