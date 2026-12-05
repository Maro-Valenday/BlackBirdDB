import { DatabaseSync } from "node:sqlite";
import { accessSync, constants, existsSync, realpathSync, statSync, statfsSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { assertSqliteDatabaseFile, countTableRows, planMigration, schemaVersionOf } from "./migrate-v2.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "./store.ts";
import { V23_SCHEMA_INDEXES, V23_SCHEMA_TABLES } from "./migrate-v23.ts";

export type MigrationPreflightStatus =
  | "PASS"
  | "FAIL"
  | "BLOCKED"
  | "PREFLIGHT_BLOCKED_UNKNOWN_OWNER"
  | "PREFLIGHT_BLOCKED_ACTIVE_WRITER"
  | "PREFLIGHT_BLOCKED_QUIESCENCE_UNPROVEN";

export type MigrationPreflightCheckStatus = "PASS" | "BLOCKED" | "FAIL" | "NOT_MEASURED";

export interface MigrationPreflightCheck {
  name: string;
  status: MigrationPreflightCheckStatus;
  detail: string;
  observed?: unknown;
}

export interface MigrationPreflightOptions {
  dbPath: string;
  backupPath: string;
  scope: "disposable" | "production";
  productionDbPath?: string;
  expectedSourceVersion?: 21 | 22 | 23;
  minFreeBytes?: number;
}

export type OwnerAccess = "READ" | "WRITE" | "UNKNOWN";
export type OwnerInventoryPathStatus = "OWNERS_REPORTED" | "NO_OWNERS_REPORTED" | "NOT_MEASURED";

export interface MigrationPreflightFileOwner {
  pid: number;
  processName: string | null;
  executablePath: string | null;
  parentProcessId: number | null;
  creationTime: string | null;
  access: OwnerAccess;
}

export interface MigrationPreflightOwnerPath {
  path: string;
  exists: boolean | null;
  status: OwnerInventoryPathStatus;
  owners: MigrationPreflightFileOwner[];
}

export interface MigrationPreflightOwnerInventory {
  observedAt: string;
  method: string;
  complete: boolean;
  limitations: string[];
  files: MigrationPreflightOwnerPath[];
}

export type ObservedState = "NONE" | "ACTIVE" | "NOT_MEASURED";

/** Runtime evidence is injected by the host; CLI users cannot supply these claims. */
export interface MigrationPreflightEvidence {
  ownerInventory: MigrationPreflightOwnerInventory;
  activeWriters: ObservedState;
  workerState: "STOPPED" | "RUNNING" | "NOT_MEASURED";
  leaseState: ObservedState;
}

export interface MigrationPreflightReport {
  status: MigrationPreflightStatus;
  scope: "disposable" | "production";
  dbPath: string;
  backupPath: string;
  targetVersion: number;
  currentVersion: number | null;
  expectedSourceVersion: number | null;
  readyForMigration: boolean;
  readyForActivation: boolean;
  checks: MigrationPreflightCheck[];
  counts: Array<{ table: string; count: number | null }>;
  appliedVersions: number[];
  pendingVersions: number[];
  reasons: string[];
}

const REQUIRED_V22_TABLES = ["bae_memory_outbox", "memory_acquisition_ledger"] as const;
const REQUIRED_V22_INDEXES = [
  "bae_memory_outbox_ready",
  "memory_acquisition_ledger_scope",
  "memory_acquisition_ledger_idempotency",
  "memory_acquisition_ledger_status",
] as const;
const REQUIRED_V23_TABLES = Object.keys(V23_SCHEMA_TABLES) as readonly string[];
const REQUIRED_V23_INDEXES = V23_SCHEMA_INDEXES.map((index) => index.name) as readonly string[];
const DISPOSABLE_MARKERS = ["disposable", ".tmp", "tmp-", "temp", "canary", "pilot", "rehearsal"];
const PRODUCTION_MARKERS = ["production", "prod", "live", "primary"];

function check(name: string, status: MigrationPreflightCheckStatus, detail: string, observed?: unknown): MigrationPreflightCheck {
  return observed === undefined ? { name, status, detail } : { name, status, detail, observed };
}

function normalizedPath(path: string): string {
  return resolve(path).toLowerCase().replaceAll("\\", "/").replace(/\/$/u, "");
}

function pathLooksProductionLike(path: string): boolean {
  const lower = normalizedPath(path);
  const file = basename(lower);
  return file === "blackbird.db" || PRODUCTION_MARKERS.some((marker) => lower.split("/").includes(marker));
}

function pathInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function canonicalExistingPath(path: string): string {
  return realpathSync.native(resolve(path));
}

function canonicalFuturePath(path: string): string {
  const target = resolve(path);
  return resolve(realpathSync.native(dirname(target)), basename(target));
}

function sameFileIdentity(left: string, right: string): boolean {
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function pathLooksDisposable(path: string): boolean {
  const canonical = normalizedPath(path);
  const temp = normalizedPath(tmpdir());
  const inTemp = pathInside(canonical, temp);
  return inTemp && DISPOSABLE_MARKERS.some((marker) => canonical.includes(marker));
}

function sqliteObjects(db: DatabaseSync, type: "table" | "index"): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type=? ORDER BY name").all(type) as Array<{ name?: unknown }>;
  return new Set(rows.map((row) => String(row.name)).filter(Boolean));
}

function integrityChecks(db: DatabaseSync): MigrationPreflightCheck[] {
  const checks: MigrationPreflightCheck[] = [];
  try {
    const row = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
    const value = String(row?.integrity_check ?? "");
    checks.push(check("integrity_check", value.toLowerCase() === "ok" ? "PASS" : "FAIL", value || "integrity_check returned no result", value));
  } catch (error) {
    checks.push(check("integrity_check", "FAIL", "integrity_check could not be read", String(error).slice(0, 200)));
  }
  try {
    const rows = db.prepare("PRAGMA foreign_key_check").all();
    checks.push(check("foreign_key_check", rows.length === 0 ? "PASS" : "FAIL", rows.length === 0 ? "no foreign-key violations" : "foreign-key violations detected", { violations: rows.length }));
  } catch (error) {
    checks.push(check("foreign_key_check", "FAIL", "foreign_key_check could not be read", String(error).slice(0, 200)));
  }
  return checks;
}

function backupTargetChecks(path: string, dbPath: string, minimum: number): MigrationPreflightCheck[] {
  const checks: MigrationPreflightCheck[] = [];
  let target: string;
  let parent: string;
  try {
    target = canonicalFuturePath(path);
    parent = realpathSync.native(dirname(resolve(path)));
  } catch {
    checks.push(check("backup_path_canonical", "BLOCKED", "backup parent path cannot be canonicalized"));
    return checks;
  }
  if (normalizedPath(target) === normalizedPath(dbPath) || (existsSync(target) && sameFileIdentity(target, dbPath))) {
    checks.push(check("backup_target_distinct", "BLOCKED", "backup target must be different from the database path"));
    return checks;
  }
  checks.push(check("backup_target_distinct", "PASS", "backup target path and file identity are distinct"));
  if (existsSync(target)) {
    checks.push(check("backup_target_absent", "BLOCKED", "backup target already exists and will not be overwritten"));
  } else {
    checks.push(check("backup_target_absent", "PASS", "backup target does not exist"));
  }
  try {
    accessSync(parent, constants.W_OK);
    checks.push(check("backup_parent", "PASS", "backup parent is writable", parent));
  } catch {
    checks.push(check("backup_parent", "BLOCKED", "backup parent is not writable", parent));
  }
  try {
    const fs = statfsSync(parent);
    const freeBytes = Number(fs.bavail) * Number(fs.bsize);
    checks.push(check("backup_free_space", freeBytes >= minimum ? "PASS" : "BLOCKED", freeBytes >= minimum ? "sufficient free space for backup" : "insufficient free space for conservative backup estimate", { freeBytes, requiredBytes: minimum }));
  } catch {
    checks.push(check("backup_free_space", "BLOCKED", "free-space check is unavailable; refusing to claim migration readiness"));
  }
  return checks;
}

function addVersionChecks(db: DatabaseSync, currentVersion: number, expected: number | undefined): { checks: MigrationPreflightCheck[]; applied: number[]; pending: number[] } {
  const plan = planMigration(db);
  const applied = plan.applied.map((row) => row.version);
  const pending = plan.pending.map((row) => row.version);
  const expectedHistory = Array.from({ length: currentVersion }, (_, index) => index + 1);
  const exactHistory = JSON.stringify(applied) === JSON.stringify(expectedHistory);
  const checks: MigrationPreflightCheck[] = [
    check("migration_history", exactHistory ? "PASS" : "FAIL", exactHistory ? "schema_migrations contains a contiguous history" : "schema_migrations has gaps, duplicates, or unexpected versions", applied),
    check("expected_source_version", expected === undefined || expected === currentVersion ? "PASS" : "BLOCKED", expected === undefined || expected === currentVersion ? "source version matches the requested preflight" : `expected schema ${expected}, observed ${currentVersion}`, { expected: expected ?? null, observed: currentVersion }),
  ];
  if (currentVersion < 21 || currentVersion > SCHEMA_VERSION) checks.push(check("supported_source_version", "BLOCKED", `only V21 through V${SCHEMA_VERSION} is accepted for this pilot readiness preflight`, currentVersion));
  const expectedPending = Array.from({ length: Math.max(0, SCHEMA_VERSION - currentVersion) }, (_, index) => currentVersion + index + 1);
  checks.push(check("migration_pending_plan", JSON.stringify(pending) === JSON.stringify(expectedPending) ? "PASS" : "FAIL", JSON.stringify(pending) === JSON.stringify(expectedPending) ? "pending migrations match the registered additive chain" : "pending migrations do not match the registered additive chain", pending));
  return { checks, applied, pending };
}

function unknownInventory(paths: string[], existing: ReadonlyMap<string, boolean>): MigrationPreflightOwnerInventory {
  return {
    observedAt: new Date().toISOString(),
    method: "NOT_MEASURED",
    complete: false,
    limitations: ["No complete process-handle inventory was supplied; an empty partial-tool result is not proof of quiescence."],
    files: paths.map((path) => ({ path, exists: existing.get(normalizedPath(path)) ?? null, status: "NOT_MEASURED", owners: [] })),
  };
}

function inventoryPath(inventory: MigrationPreflightOwnerInventory, path: string): MigrationPreflightOwnerPath | undefined {
  const key = normalizedPath(path);
  return inventory.files.find((file) => normalizedPath(file.path) === key);
}

function ownerRecordComplete(owner: MigrationPreflightFileOwner): boolean {
  return Number.isInteger(owner.pid) && owner.pid > 0
    && typeof owner.processName === "string" && owner.processName.length > 0
    && typeof owner.executablePath === "string" && owner.executablePath.length > 0
    && Number.isInteger(owner.parentProcessId)
    && typeof owner.creationTime === "string" && owner.creationTime.length > 0
    && ["READ", "WRITE", "UNKNOWN"].includes(owner.access);
}

export function runMigrationPreflight(
  options: MigrationPreflightOptions,
  evidence?: MigrationPreflightEvidence,
): MigrationPreflightReport {
  const requestedDbPath = options.dbPath.trim();
  const requestedBackupPath = options.backupPath.trim();
  const checks: MigrationPreflightCheck[] = [];
  const reasons: string[] = [];
  const expected = options.expectedSourceVersion;
  let dbPath = requestedDbPath ? resolve(requestedDbPath) : "";
  let backupPath = requestedBackupPath ? resolve(requestedBackupPath) : "";
  let canonicalDbPath: string | null = null;
  let canonicalBackupPath: string | null = null;
  const pathAlias = { db: false, backup: false };

  if (!requestedDbPath || !requestedBackupPath) {
    checks.push(check("explicit_paths", "FAIL", "--db and --backup are required"));
  } else {
    checks.push(check("explicit_paths", "PASS", "database and backup paths were explicitly supplied"));
  }

  if (requestedDbPath && existsSync(dbPath)) {
    try {
      canonicalDbPath = canonicalExistingPath(dbPath);
      pathAlias.db = normalizedPath(canonicalDbPath) !== normalizedPath(dbPath);
      dbPath = canonicalDbPath;
    } catch {
      checks.push(check("db_path_canonical", "NOT_MEASURED", "database path could not be canonicalized"));
    }
  } else {
    checks.push(check("db_path_canonical", "NOT_MEASURED", "database path does not exist or was not supplied"));
  }

  if (requestedBackupPath) {
    try {
      canonicalBackupPath = existsSync(backupPath) ? canonicalExistingPath(backupPath) : canonicalFuturePath(backupPath);
      pathAlias.backup = normalizedPath(canonicalBackupPath) !== normalizedPath(backupPath);
      backupPath = canonicalBackupPath;
    } catch {
      checks.push(check("backup_path_canonical", "NOT_MEASURED", "backup path or parent could not be canonicalized"));
    }
  }

  const defaultProductionPath = process.env.BLACKBIRD_DB?.trim() || resolve(process.cwd(), "data", "blackbird.db");
  const configuredProductionPath = options.productionDbPath?.trim() || defaultProductionPath;
  let canonicalProductionPath: string | null = null;
  try {
    if (existsSync(configuredProductionPath)) canonicalProductionPath = canonicalExistingPath(configuredProductionPath);
  } catch { canonicalProductionPath = null; }

  const sameAsProduction = canonicalDbPath !== null && canonicalProductionPath !== null
    && (normalizedPath(canonicalDbPath) === normalizedPath(canonicalProductionPath) || sameFileIdentity(canonicalDbPath, canonicalProductionPath));
  const productionLike = canonicalDbPath !== null && pathLooksProductionLike(canonicalDbPath);
  const disposableLike = canonicalDbPath !== null && pathLooksDisposable(canonicalDbPath) && !productionLike && !sameAsProduction;
  const scopeOk = options.scope === "production"
    ? canonicalDbPath !== null && (sameAsProduction || productionLike)
    : canonicalDbPath !== null && disposableLike;
  checks.push(check("path_scope", scopeOk ? "PASS" : "BLOCKED", scopeOk
    ? `canonical target matches the explicit ${options.scope} scope`
    : "canonical target does not match the explicit scope or aliases the configured production database", {
      scope: options.scope,
      dbPath: canonicalDbPath,
      aliasDetected: pathAlias.db,
      sameAsConfiguredProduction: sameAsProduction,
    }));
  checks.push(check("canonical_path_alias", pathAlias.db || pathAlias.backup ? "BLOCKED" : "PASS", pathAlias.db || pathAlias.backup
    ? "symbolic or junction alias paths are refused; pass canonical paths explicitly"
    : "requested paths resolve to canonical paths", pathAlias));

  const metadataAccessible = canonicalDbPath !== null && existsSync(canonicalDbPath);
  try {
    if (metadataAccessible) accessSync(canonicalDbPath!, constants.R_OK);
    checks.push(check("DB_FILE_ACCESSIBLE", metadataAccessible ? "PASS" : "FAIL", metadataAccessible ? "target file exists and read access metadata is available; SQLite has not been opened" : "target file is absent", { exists: metadataAccessible }));
  } catch {
    checks.push(check("DB_FILE_ACCESSIBLE", "FAIL", "target file metadata or read access is unavailable"));
  }

  const filePaths = canonicalDbPath === null ? [] : [canonicalDbPath, `${canonicalDbPath}-wal`, `${canonicalDbPath}-shm`, `${canonicalDbPath}-journal`];
  const pathExists = new Map<string, boolean>();
  for (const path of filePaths) {
    let present = false;
    try { present = existsSync(path); } catch { /* a failed metadata query remains false only for sidecar display */ }
    pathExists.set(normalizedPath(path), present);
  }
  for (const [name, suffix] of [["WAL_PRESENT", "-wal"], ["SHM_PRESENT", "-shm"], ["JOURNAL_PRESENT", "-journal"]] as const) {
    const path = canonicalDbPath === null ? "" : `${canonicalDbPath}${suffix}`;
    const present = path !== "" && (pathExists.get(normalizedPath(path)) ?? false);
    checks.push(check(name, canonicalDbPath === null ? "NOT_MEASURED" : "PASS", canonicalDbPath === null ? "database path is not canonical" : "sidecar metadata observed; presence alone does not prove writer state", { present }));
  }

  const ownerInventory = evidence?.ownerInventory ?? unknownInventory(filePaths, pathExists);
  const inventoryPaths = ownerInventory.files.map((file) => normalizedPath(file.path));
  const inventoryComplete = ownerInventory.complete === true && ownerInventory.files.length === filePaths.length
    && new Set(inventoryPaths).size === inventoryPaths.length
    && filePaths.every((path) => {
      const found = inventoryPath(ownerInventory, path);
      if (found === undefined || found.exists !== pathExists.get(normalizedPath(path)) || !found.owners.every(ownerRecordComplete)) return false;
      if (found.status === "NO_OWNERS_REPORTED") return found.owners.length === 0;
      if (found.status === "OWNERS_REPORTED") return found.owners.length > 0;
      return false;
    });
  const ownersForDb = canonicalDbPath === null ? undefined : inventoryPath(ownerInventory, canonicalDbPath);
  const allOwners = ownerInventory.files.flatMap((file) => file.owners);
  const unclassifiedOwners = allOwners.filter((owner) => owner.access === "UNKNOWN");
  const ownerCheckStatus: MigrationPreflightCheckStatus = inventoryComplete ? "PASS" : "NOT_MEASURED";
  checks.push(check("DB_OWNER_IDENTIFIED", ownerCheckStatus, inventoryComplete ? "complete inventory reports the DB owner set" : "DB owner identity is unknown because the handle inventory is incomplete", ownersForDb?.owners ?? []));
  const writerEvidence = evidence?.activeWriters ?? "NOT_MEASURED";
  const confirmedWriterOwner = allOwners.filter((owner) => owner.access === "WRITE");
  const writerOwnerKnown = inventoryComplete && unclassifiedOwners.length === 0 && (confirmedWriterOwner.length > 0 || writerEvidence === "NONE");
  checks.push(check("WRITER_OWNER_IDENTIFIED", writerOwnerKnown ? "PASS" : "NOT_MEASURED", writerOwnerKnown ? "writer ownership is classified by complete evidence" : "writer owner/access mode is unknown", confirmedWriterOwner));
  checks.push(check("ALL_REQUIRED_OWNERS_IDENTIFIED", inventoryComplete ? "PASS" : "NOT_MEASURED", inventoryComplete ? "all requested DB and sidecar paths have complete owner entries" : "owner inventory is incomplete or omits one or more DB/sidecar paths", { method: ownerInventory.method, limitations: ownerInventory.limitations }));
  const activeWriterState = confirmedWriterOwner.length > 0 || writerEvidence === "ACTIVE"
    ? "ACTIVE"
    : !inventoryComplete || unclassifiedOwners.length > 0
      ? "NOT_MEASURED"
      : writerEvidence;
  checks.push(check("ACTIVE_WRITERS_CONFIRMED", activeWriterState === "NONE" ? "PASS" : activeWriterState === "ACTIVE" ? "BLOCKED" : "NOT_MEASURED", activeWriterState === "NONE" ? "complete evidence confirms no active writers" : activeWriterState === "ACTIVE" ? "an active writer is confirmed" : "active writer state is unknown", { evidence: writerEvidence, writeAccessOwners: confirmedWriterOwner }));
  const workerState = evidence?.workerState ?? "NOT_MEASURED";
  checks.push(check("WORKER_STATE_CONFIRMED", workerState === "NOT_MEASURED" ? "NOT_MEASURED" : "PASS", workerState === "NOT_MEASURED" ? "in-process worker state is unknown" : `worker state is confirmed ${workerState}`, { state: workerState }));
  const leaseState = evidence?.leaseState ?? "NOT_MEASURED";
  checks.push(check("LEASE_STATE_CONFIRMED", leaseState === "NOT_MEASURED" ? "NOT_MEASURED" : leaseState === "ACTIVE" ? "BLOCKED" : "PASS", leaseState === "NOT_MEASURED" ? "lease state is unknown" : leaseState === "ACTIVE" ? "one or more active leases are confirmed" : "no active leases are confirmed", { state: leaseState }));

  const sidecarsPresent = filePaths.slice(1).some((path) => pathExists.get(normalizedPath(path)) === true);
  const dbOwnersKnownEmpty = inventoryComplete && allOwners.length === 0;
  const quiescenceConfirmed = inventoryComplete && dbOwnersKnownEmpty && activeWriterState === "NONE"
    && workerState === "STOPPED" && leaseState === "NONE" && !sidecarsPresent;
  checks.push(check("QUIESCENCE_CONFIRMED", quiescenceConfirmed ? "PASS" : "NOT_MEASURED", quiescenceConfirmed
    ? "complete owner, writer, worker, lease, and sidecar evidence confirms quiescence"
    : "quiescence is not proven; sidecar absence alone is not evidence", {
      ownerInventoryComplete: inventoryComplete,
      ownerCount: allOwners.length,
      activeWriters: activeWriterState,
      workerState,
      leaseState,
      sidecarsPresent,
    }));

  const minimumFree = Math.max(16 * 1024 * 1024, Math.trunc(options.minFreeBytes ?? (canonicalDbPath && existsSync(canonicalDbPath) ? Math.max(16 * 1024 * 1024, statSync(canonicalDbPath).size * 2) : 16 * 1024 * 1024)));
  if (canonicalDbPath !== null && canonicalBackupPath !== null) checks.push(...backupTargetChecks(canonicalBackupPath, canonicalDbPath, minimumFree));
  else checks.push(check("backup_path", "BLOCKED", "canonical DB and backup paths are required before checking backup safety"));

  let currentVersion: number | null = null;
  let applied: number[] = [];
  let pending: number[] = [];
  let counts: Array<{ table: string; count: number | null }> = [];
  let db: DatabaseSync | null = null;
  const preOpenSafe = scopeOk && !pathAlias.db && !pathAlias.backup && quiescenceConfirmed
    && !sidecarsPresent && checks.find((item) => item.name === "DB_FILE_ACCESSIBLE")?.status === "PASS"
    && checks.filter((item) => item.name.startsWith("backup_")).every((item) => item.status === "PASS");
  if (preOpenSafe && canonicalDbPath !== null) {
    try {
      assertSqliteDatabaseFile(canonicalDbPath, "preflight");
      checks.push(check("sqlite_header", "PASS", "SQLite header verified after owner/quiescence gates"));
      db = new DatabaseSync(canonicalDbPath, { readOnly: true });
      db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0;");
      currentVersion = schemaVersionOf(db);
      checks.push(check("SCHEMA_VERSION_CONFIRMED", "PASS", "schema version read after owner/quiescence gates", currentVersion));
      const versionResult = addVersionChecks(db, currentVersion, expected);
      checks.push(...versionResult.checks);
      applied = versionResult.applied;
      pending = versionResult.pending;
      counts = countTableRows(db);
      const dbChecks = integrityChecks(db);
      checks.push(...dbChecks);
      const integrityOk = dbChecks.some((item) => item.name === "integrity_check" && item.status === "PASS")
        && dbChecks.some((item) => item.name === "foreign_key_check" && item.status === "PASS");
      checks.push(check("DB_INTEGRITY_VERIFIED", integrityOk ? "PASS" : "FAIL", integrityOk ? "integrity and foreign keys verified" : "integrity or foreign-key verification failed"));
      const tables = sqliteObjects(db, "table");
      const indexes = sqliteObjects(db, "index");
      if (currentVersion >= 22) {
        const missingTables = REQUIRED_V22_TABLES.filter((name) => !tables.has(name));
        const missingIndexes = REQUIRED_V22_INDEXES.filter((name) => !indexes.has(name));
        checks.push(check("v22_tables", missingTables.length === 0 ? "PASS" : "FAIL", missingTables.length === 0 ? "V22 outbox and ledger tables are present" : `missing V22 tables: ${missingTables.join(", ")}`, missingTables));
        checks.push(check("v22_indexes", missingIndexes.length === 0 ? "PASS" : "FAIL", missingIndexes.length === 0 ? "V22 query indexes are present" : `missing V22 indexes: ${missingIndexes.join(", ")}`, missingIndexes));
      }
      if (currentVersion >= 23) {
        const missingTables = REQUIRED_V23_TABLES.filter((name) => !tables.has(name));
        const missingIndexes = REQUIRED_V23_INDEXES.filter((name) => !indexes.has(name));
        checks.push(check("v23_context_tables", missingTables.length === 0 ? "PASS" : "FAIL", missingTables.length === 0 ? "V23 revision-aware cache and delivery tables are present" : `missing V23 tables: ${missingTables.join(", ")}`, missingTables));
        checks.push(check("v23_context_indexes", missingIndexes.length === 0 ? "PASS" : "FAIL", missingIndexes.length === 0 ? "V23 cache and delivery indexes are present" : `missing V23 indexes: ${missingIndexes.join(", ")}`, missingIndexes));
      } else if (currentVersion === 21) {
        const unexpected = [...REQUIRED_V22_TABLES, ...REQUIRED_V22_INDEXES].filter((name) => tables.has(name) || indexes.has(name));
        checks.push(check("v22_objects_absent_before_migration", unexpected.length === 0 ? "PASS" : "FAIL", unexpected.length === 0 ? "V22 objects are not pre-provisioned" : `V22 objects exist without migration bookkeeping: ${unexpected.join(", ")}`, unexpected));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240);
      checks.push(check("read_only_open", "FAIL", "read-only open or verification failed", message));
    } finally {
      try { db?.close(); } catch { /* preserve the preflight result */ }
    }
  } else {
    checks.push(check("SCHEMA_VERSION_CONFIRMED", "NOT_MEASURED", "schema was not read because ownership/quiescence gates did not pass"));
    checks.push(check("DB_INTEGRITY_VERIFIED", "NOT_MEASURED", "integrity was not checked because ownership/quiescence gates did not pass"));
  }

  for (const item of checks) if (item.status !== "PASS") reasons.push(`${item.name}: ${item.detail}`);
  const hasFailure = checks.some((item) => item.status === "FAIL");
  const activeWriter = activeWriterState === "ACTIVE";
  const unknownOwner = !inventoryComplete || !writerOwnerKnown || unclassifiedOwners.length > 0
    || workerState === "NOT_MEASURED" || leaseState === "NOT_MEASURED"
    || pathAlias.db || sameAsProduction && options.scope === "disposable";
  const ownerEvidenceBlocked = checks.some((item) => item.name === "path_scope" && item.status !== "PASS");
  const quiescenceUnproven = !quiescenceConfirmed || ownerEvidenceBlocked || sidecarsPresent;
  const status: MigrationPreflightStatus = hasFailure
    ? "FAIL"
    : activeWriter
      ? "PREFLIGHT_BLOCKED_ACTIVE_WRITER"
      : unknownOwner
        ? "PREFLIGHT_BLOCKED_UNKNOWN_OWNER"
        : quiescenceUnproven
          ? "PREFLIGHT_BLOCKED_QUIESCENCE_UNPROVEN"
          : checks.some((item) => item.status !== "PASS")
            ? "BLOCKED"
            : "PASS";
  return {
    status,
    scope: options.scope,
    dbPath,
    backupPath,
    targetVersion: SCHEMA_VERSION,
    currentVersion,
    expectedSourceVersion: expected ?? null,
    readyForMigration: status === "PASS" && currentVersion !== null && currentVersion < SCHEMA_VERSION,
    readyForActivation: status === "PASS" && currentVersion === SCHEMA_VERSION,
    checks,
    counts,
    appliedVersions: applied,
    pendingVersions: pending,
    reasons: [...new Set(reasons)],
  };
}

export function formatMigrationPreflightJson(report: MigrationPreflightReport): string {
  return JSON.stringify(report, null, 2);
}
