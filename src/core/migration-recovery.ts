import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { backupDatabase, assertSqliteDatabaseFile, schemaVersionOf, verifyBackup } from "./migrate-v2.ts";
import { inspectSqliteFileOwners } from "./sqlite-file-ownership.ts";

export type MigrationRecoveryStatus =
  | "RECOVERY_READY"
  | "RECOVERY_COMPLETED"
  | "RECOVERY_BLOCKED_WRONG_SCOPE"
  | "RECOVERY_BLOCKED_INVALID_PATH"
  | "RECOVERY_BLOCKED_SIDECAR"
  | "RECOVERY_BLOCKED_UNKNOWN_OWNER"
  | "RECOVERY_BLOCKED_ACTIVE_OWNER"
  | "RECOVERY_BLOCKED_ACTIVE_WORKER"
  | "RECOVERY_BLOCKED_UNKNOWN_WORKER"
  | "RECOVERY_BLOCKED_ACTIVE_LEASE"
  | "RECOVERY_BLOCKED_UNKNOWN_LEASE"
  | "RECOVERY_BLOCKED_TARGET_CHANGED"
  | "RECOVERY_BLOCKED_CONFIRMATION"
  | "RECOVERY_FAILED";

export interface MigrationRecoveryCheck {
  name: string;
  status: "PASS" | "BLOCKED" | "FAIL" | "NOT_MEASURED";
  detail: string;
  observed?: unknown;
}

export interface MigrationRecoveryOptions {
  dbPath: string;
  backupPath: string;
  scope: string;
  expectedBackupSha256: string;
  apply?: boolean;
  confirmTargetPath?: string;
  confirmBackupSha256?: string;
  expectedTargetSha256?: string;
}

export interface MigrationRecoveryWorkerEvidence {
  status: "STOPPED" | "RUNNING" | "NOT_MEASURED";
  detail: string;
}

export interface MigrationRecoveryReport {
  status: MigrationRecoveryStatus;
  mode: "DRY_RUN" | "APPLY";
  attemptId: string;
  observedAt: string;
  targetPath: string;
  backupPath: string;
  targetSha256: string | null;
  backupSha256: string | null;
  backupSchemaVersion: number | null;
  protectiveBackupPath: string | null;
  checks: MigrationRecoveryCheck[];
  blockers: string[];
}

interface FileIdentity {
  canonicalPath: string;
  device: string;
  inode: string;
}

interface LeaseCheck {
  status: "CLEAR" | "ACTIVE" | "UNKNOWN";
  detail: string;
  active: number;
}

/** @internal Test seam only. The CLI never accepts an inventory or evidence override. */
export interface MigrationRecoveryDependencies {
  inspectFileOwners?: typeof inspectSqliteFileOwners;
  /** @internal Test seam only. No CLI argument can provide worker evidence. */
  inspectWorkerState?: () => MigrationRecoveryWorkerEvidence;
  now?: () => Date;
  createId?: () => string;
}

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const HASH_PATTERN = /^[a-f0-9]{64}$/iu;

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function canonicalFile(path: string): FileIdentity {
  if (!isAbsolute(path)) throw new Error("RECOVERY_PATH_MUST_BE_ABSOLUTE");
  const canonicalPath = realpathSync.native(path);
  const info = statSync(canonicalPath, { bigint: true });
  if (!info.isFile()) throw new Error("RECOVERY_PATH_NOT_REGULAR_FILE");
  return { canonicalPath, device: String(info.dev), inode: String(info.ino) };
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  if (process.platform === "win32") {
    return left.canonicalPath.toLowerCase() === right.canonicalPath.toLowerCase()
      || left.device === right.device && left.inode === right.inode;
  }
  return left.canonicalPath === right.canonicalPath || left.device === right.device && left.inode === right.inode;
}

function isInside(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && rel !== ".." && !isAbsolute(rel));
}

function disposableScope(target: string, backup: string): boolean {
  const tempRoot = realpathSync.native(tmpdir());
  if (!isInside(tempRoot, target) || !isInside(tempRoot, backup)) return false;
  const targetRel = relative(tempRoot, target).toLowerCase().replaceAll("\\", "/");
  const backupRel = relative(tempRoot, backup).toLowerCase().replaceAll("\\", "/");
  const marker = "bbdb-migration-recovery-disposable-";
  return targetRel.split("/").some((part) => part.startsWith(marker))
    && backupRel.split("/").some((part) => part.startsWith(marker));
}

function sidecarsFor(path: string): Array<{ path: string; exists: boolean }> {
  return SIDECAR_SUFFIXES.map((suffix) => {
    const sidecarPath = `${path}${suffix}`;
    return { path: sidecarPath, exists: existsSync(sidecarPath) };
  });
}

function readOnlyDatabase(path: string): { schemaVersion: number; integrity: string; foreignKeyViolations: number; lease: LeaseCheck } {
  assertSqliteDatabaseFile(path, "validate");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const integrity = String((db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined)?.integrity_check ?? "");
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all().length;
    let lease: LeaseCheck = { status: "CLEAR", detail: "V22 outbox is absent; no acquisition lease table exists", active: 0 };
    const outboxExists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='bae_memory_outbox'").get() !== undefined;
    if (outboxExists) {
      try {
        const rows = db.prepare("SELECT status, lease_until FROM bae_memory_outbox WHERE status='PROCESSING'").all() as Array<{ status?: unknown; lease_until?: unknown }>;
        const invalid = rows.filter((row) => typeof row.lease_until !== "string" || !Number.isFinite(Date.parse(String(row.lease_until))));
        const nowMs = Date.now();
        const active = rows.filter((row) => Date.parse(String(row.lease_until)) > nowMs).length;
        if (invalid.length > 0) lease = { status: "UNKNOWN", detail: "one or more processing lease timestamps are missing or invalid", active };
        else if (active > 0) lease = { status: "ACTIVE", detail: "one or more unexpired processing leases exist", active };
        else lease = { status: "CLEAR", detail: rows.length === 0 ? "no processing leases exist" : "all processing leases are expired", active: 0 };
      } catch {
        lease = { status: "UNKNOWN", detail: "outbox lease state could not be read", active: 0 };
      }
    }
    return { schemaVersion: schemaVersionOf(db), integrity, foreignKeyViolations, lease };
  } finally {
    db.close();
  }
}

function normalizeOwnerInventory(value: ReturnType<typeof inspectSqliteFileOwners>, expectedPaths: readonly string[]): {
  complete: boolean;
  owners: Array<{ pid: number; processName: string | null; executablePath: string | null; parentPid: number | null; creationTime: string | null; access: string }>;
  observedAt: string;
  method: string;
  limitations: string[];
} {
  const inventory = value as unknown as {
    complete?: unknown;
    observedAt?: unknown;
    method?: unknown;
    limitations?: unknown;
    files?: Array<{ path?: unknown; status?: unknown; exists?: unknown; owners?: Array<Record<string, unknown>> }>;
  };
  const files = inventory.files ?? [];
  const owners = files.flatMap((file) => file.owners ?? []).map((owner) => ({
    pid: Number(owner.pid),
    processName: typeof owner.processName === "string" ? owner.processName : null,
    executablePath: typeof owner.executablePath === "string" ? owner.executablePath : null,
    parentPid: typeof owner.parentPid === "number" ? owner.parentPid
      : typeof owner.parentProcessId === "number" ? owner.parentProcessId : null,
    creationTime: typeof owner.creationTime === "string" ? owner.creationTime : null,
    access: typeof owner.access === "string" ? owner.access : "UNKNOWN",
  }));
  const byPath = new Map(files.filter((file) => typeof file.path === "string").map((file) => [resolve(String(file.path)).toLowerCase(), file]));
  const allPathsCovered = expectedPaths.every((path) => {
    const file = byPath.get(resolve(path).toLowerCase());
    if (!file) return false;
    const fileOwners = file.owners ?? [];
    return file.status === "NO_OWNERS_REPORTED" && fileOwners.length === 0
      || file.status === "OWNERS_REPORTED" && fileOwners.length > 0;
  });
  return {
    complete: inventory.complete === true && allPathsCovered,
    owners,
    observedAt: typeof inventory.observedAt === "string" ? inventory.observedAt : "",
    method: typeof inventory.method === "string" ? inventory.method : "UNKNOWN",
    limitations: Array.isArray(inventory.limitations) ? inventory.limitations.map(String) : ["owner inventory shape unavailable"],
  };
}

function makeReport(
  options: MigrationRecoveryOptions,
  attemptId: string,
  checks: MigrationRecoveryCheck[],
  values: Partial<Pick<MigrationRecoveryReport, "targetPath" | "backupPath" | "targetSha256" | "backupSha256" | "backupSchemaVersion" | "protectiveBackupPath">> = {},
): MigrationRecoveryReport {
  const blockers = checks.filter((item) => item.status === "BLOCKED" || item.status === "FAIL" || item.status === "NOT_MEASURED").map((item) => `${item.name}: ${item.detail}`);
  let status: MigrationRecoveryStatus = "RECOVERY_READY";
  if (blockers.length > 0) {
    status = checks.some((item) => item.name === "target_sidecars" && item.status !== "PASS") ? "RECOVERY_BLOCKED_SIDECAR"
      : checks.some((item) => item.name === "file_owners" && item.status === "NOT_MEASURED") ? "RECOVERY_BLOCKED_UNKNOWN_OWNER"
      : checks.some((item) => item.name === "file_owners" && item.status === "BLOCKED") ? "RECOVERY_BLOCKED_ACTIVE_OWNER"
      : checks.some((item) => item.name === "worker_state" && item.status === "BLOCKED") ? "RECOVERY_BLOCKED_ACTIVE_WORKER"
      : checks.some((item) => item.name === "worker_state" && item.status === "NOT_MEASURED") ? "RECOVERY_BLOCKED_UNKNOWN_WORKER"
      : checks.some((item) => item.name === "lease_state" && item.status === "BLOCKED") ? "RECOVERY_BLOCKED_ACTIVE_LEASE"
      : checks.some((item) => item.name === "lease_state" && item.status === "NOT_MEASURED") ? "RECOVERY_BLOCKED_UNKNOWN_LEASE"
      : checks.some((item) => item.name === "target_fingerprint" && item.status === "BLOCKED") ? "RECOVERY_BLOCKED_TARGET_CHANGED"
      : checks.some((item) => item.name === "confirmation" && item.status !== "PASS") ? "RECOVERY_BLOCKED_CONFIRMATION"
      : checks.some((item) => item.name === "scope" && item.status !== "PASS") ? "RECOVERY_BLOCKED_WRONG_SCOPE"
      : "RECOVERY_BLOCKED_INVALID_PATH";
  }
  return {
    status,
    mode: options.apply === true ? "APPLY" : "DRY_RUN",
    attemptId,
    observedAt: new Date().toISOString(),
    targetPath: values.targetPath ?? resolve(options.dbPath),
    backupPath: values.backupPath ?? resolve(options.backupPath),
    targetSha256: values.targetSha256 ?? null,
    backupSha256: values.backupSha256 ?? null,
    backupSchemaVersion: values.backupSchemaVersion ?? null,
    protectiveBackupPath: values.protectiveBackupPath ?? null,
    checks,
    blockers,
  };
}

/**
 * Validate and optionally restore a disposable target. The real CLI calls this
 * without dependencies; injected inspectors are an internal disposable-test seam.
 */
export function runMigrationRecovery(
  options: MigrationRecoveryOptions,
  dependencies: MigrationRecoveryDependencies = {},
): MigrationRecoveryReport {
  const attemptId = dependencies.createId?.() ?? randomUUID();
  const checks: MigrationRecoveryCheck[] = [];
  const add = (name: string, status: MigrationRecoveryCheck["status"], detail: string, observed?: unknown): void => {
    checks.push({ name, status, detail, ...(observed === undefined ? {} : { observed }) });
  };
  const partial = (status: MigrationRecoveryStatus): MigrationRecoveryReport => ({
    ...makeReport(options, attemptId, checks), status,
  });

  if (options.scope !== "disposable") {
    add("scope", "BLOCKED", "this recovery command only supports disposable scope");
    return partial("RECOVERY_BLOCKED_WRONG_SCOPE");
  }
  add("scope", "PASS", "requested scope is disposable; production recovery is not supported by this command");

  let workerEvidence: MigrationRecoveryWorkerEvidence = { status: "NOT_MEASURED", detail: "no trusted worker-state inspector was supplied" };
  try {
    workerEvidence = dependencies.inspectWorkerState?.() ?? workerEvidence;
  } catch {
    workerEvidence = { status: "NOT_MEASURED", detail: "trusted worker-state inspection failed" };
  }
  add("worker_state", workerEvidence.status === "STOPPED" ? "PASS" : workerEvidence.status === "RUNNING" ? "BLOCKED" : "NOT_MEASURED",
    workerEvidence.detail, workerEvidence.status);
  if (options.apply === true && workerEvidence.status !== "STOPPED") {
    return partial(workerEvidence.status === "RUNNING" ? "RECOVERY_BLOCKED_ACTIVE_WORKER" : "RECOVERY_BLOCKED_UNKNOWN_WORKER");
  }

  if (!isAbsolute(options.dbPath) || !isAbsolute(options.backupPath) || !HASH_PATTERN.test(options.expectedBackupSha256)) {
    add("canonical_paths", "FAIL", "target, backup, and a 64-character expected backup SHA-256 are required");
    return partial("RECOVERY_BLOCKED_INVALID_PATH");
  }

  let target: FileIdentity;
  let backup: FileIdentity;
  try {
    target = canonicalFile(options.dbPath);
    backup = canonicalFile(options.backupPath);
  } catch (error) {
    add("canonical_paths", "FAIL", error instanceof Error ? error.message : "canonical path resolution failed");
    return partial("RECOVERY_BLOCKED_INVALID_PATH");
  }
  if (!disposableScope(target.canonicalPath, backup.canonicalPath)) {
    add("scope", "BLOCKED", "canonical target and backup must both be inside a dedicated disposable recovery root under the OS temp directory");
    return partial("RECOVERY_BLOCKED_WRONG_SCOPE");
  }
  if (sameFile(target, backup)) {
    add("file_identity", "FAIL", "target and backup resolve to the same file identity");
    return partial("RECOVERY_BLOCKED_INVALID_PATH");
  }
  add("canonical_paths", "PASS", "target and backup are existing canonical regular files", { target: target.canonicalPath, backup: backup.canonicalPath });
  add("file_identity", "PASS", "target and backup have distinct canonical paths and file identities");

  const targetSidecars = sidecarsFor(target.canonicalPath);
  const backupSidecars = sidecarsFor(backup.canonicalPath);
  const presentSidecars = [...targetSidecars, ...backupSidecars].filter((entry) => entry.exists);
  add("target_sidecars", presentSidecars.length === 0 ? "PASS" : "BLOCKED", presentSidecars.length === 0 ? "target and backup have no WAL, SHM, or journal sidecars" : "sidecar presence blocks recovery; no sidecar will be removed", presentSidecars);
  if (presentSidecars.length > 0) return partial("RECOVERY_BLOCKED_SIDECAR");

  const ownerInspector = dependencies.inspectFileOwners ?? inspectSqliteFileOwners;
  const ownerPaths = [target.canonicalPath, backup.canonicalPath, ...targetSidecars.map((item) => item.path), ...backupSidecars.map((item) => item.path)];
  let ownerInventory: ReturnType<typeof inspectSqliteFileOwners>;
  try {
    ownerInventory = ownerInspector(ownerPaths);
  } catch {
    add("file_owners", "NOT_MEASURED", "file-owner inspection failed; no database was opened and recovery is blocked");
    return partial("RECOVERY_BLOCKED_UNKNOWN_OWNER");
  }
  const normalizedOwners = normalizeOwnerInventory(ownerInventory, ownerPaths);
  if (!normalizedOwners.complete) {
    add("file_owners", "NOT_MEASURED", "file-owner inventory is incomplete; an empty result does not prove the files are unowned", {
      observedAt: normalizedOwners.observedAt,
      method: normalizedOwners.method,
      limitations: normalizedOwners.limitations,
      reportedOwners: normalizedOwners.owners,
    });
    return partial("RECOVERY_BLOCKED_UNKNOWN_OWNER");
  }
  if (normalizedOwners.owners.length > 0) {
    add("file_owners", "BLOCKED", "one or more processes own a target, backup, or sidecar file; recovery requires no open owners", normalizedOwners.owners);
    return partial("RECOVERY_BLOCKED_ACTIVE_OWNER");
  }
  add("file_owners", "PASS", "complete owner inventory reports no handles for target, backup, or sidecars", {
    observedAt: normalizedOwners.observedAt,
    method: normalizedOwners.method,
  });

  let targetFacts: ReturnType<typeof readOnlyDatabase>;
  let backupFacts: ReturnType<typeof readOnlyDatabase>;
  let targetSha256: string;
  let backupSha256: string;
  try {
    targetSha256 = hashFile(target.canonicalPath);
    backupSha256 = hashFile(backup.canonicalPath);
    if (backupSha256.toLowerCase() !== options.expectedBackupSha256.toLowerCase()) {
      add("backup_sha256", "FAIL", "backup SHA-256 does not match the explicitly expected digest", { expected: options.expectedBackupSha256.toLowerCase(), observed: backupSha256 });
      return partial("RECOVERY_BLOCKED_INVALID_PATH");
    }
    add("backup_sha256", "PASS", "backup SHA-256 matches the expected value", backupSha256);
    targetFacts = readOnlyDatabase(target.canonicalPath);
    backupFacts = readOnlyDatabase(backup.canonicalPath);
  } catch (error) {
    add("sqlite_images", "FAIL", error instanceof Error ? error.message.slice(0, 240) : "target or backup could not be validated read-only");
    return partial("RECOVERY_BLOCKED_INVALID_PATH");
  }
  add("target_fingerprint", options.apply === true && options.expectedTargetSha256?.toLowerCase() !== targetSha256.toLowerCase() ? "BLOCKED" : "PASS",
    options.apply === true && options.expectedTargetSha256?.toLowerCase() !== targetSha256.toLowerCase()
      ? "target SHA-256 changed since the dry-run plan or was not supplied"
      : "target SHA-256 is recorded for confirmation", targetSha256);
  add("sqlite_images", targetFacts.integrity === "ok" && targetFacts.foreignKeyViolations === 0 && backupFacts.integrity === "ok" && backupFacts.foreignKeyViolations === 0 ? "PASS" : "FAIL",
    "target and backup read-only integrity/foreign-key checks", {
      target: { schemaVersion: targetFacts.schemaVersion, integrity: targetFacts.integrity, foreignKeyViolations: targetFacts.foreignKeyViolations },
      backup: { schemaVersion: backupFacts.schemaVersion, integrity: backupFacts.integrity, foreignKeyViolations: backupFacts.foreignKeyViolations },
    });
  if (targetFacts.integrity !== "ok" || backupFacts.integrity !== "ok" || targetFacts.foreignKeyViolations !== 0 || backupFacts.foreignKeyViolations !== 0) {
    return partial("RECOVERY_BLOCKED_INVALID_PATH");
  }
  add("lease_state", targetFacts.lease.status === "CLEAR" ? "PASS" : targetFacts.lease.status === "ACTIVE" ? "BLOCKED" : "NOT_MEASURED", targetFacts.lease.detail, { active: targetFacts.lease.active });
  if (targetFacts.lease.status !== "CLEAR") return partial(targetFacts.lease.status === "ACTIVE" ? "RECOVERY_BLOCKED_ACTIVE_LEASE" : "RECOVERY_BLOCKED_UNKNOWN_LEASE");
  if (options.apply === true && options.expectedTargetSha256?.toLowerCase() !== targetSha256.toLowerCase()) return partial("RECOVERY_BLOCKED_TARGET_CHANGED");

  if (options.apply !== true) {
    add("confirmation", "PASS", "dry-run only; no file will be changed");
    return makeReport(options, attemptId, checks, {
      targetPath: target.canonicalPath,
      backupPath: backup.canonicalPath,
      targetSha256,
      backupSha256,
      backupSchemaVersion: backupFacts.schemaVersion,
      protectiveBackupPath: join(dirname(target.canonicalPath), `recovery-protective-${attemptId}.db`),
    });
  }

  if (options.confirmTargetPath !== target.canonicalPath || options.confirmBackupSha256?.toLowerCase() !== backupSha256.toLowerCase()) {
    add("confirmation", "BLOCKED", "apply requires exact canonical target and backup SHA-256 confirmation");
    return partial("RECOVERY_BLOCKED_CONFIRMATION");
  }
  add("confirmation", "PASS", "apply is explicitly confirmed for the canonical target and verified backup digest");

  const protectiveBackupPath = join(dirname(target.canonicalPath), `recovery-protective-${attemptId}.db`);
  if (existsSync(protectiveBackupPath)) {
    add("protective_backup", "FAIL", "generated protective backup path already exists; refusing to overwrite it", protectiveBackupPath);
    return partial("RECOVERY_FAILED");
  }
  let protectiveDb: DatabaseSync | null = null;
  try {
    protectiveDb = new DatabaseSync(target.canonicalPath, { readOnly: true });
    const protective = backupDatabase(protectiveDb, protectiveBackupPath);
    const protectiveSnapshot = new DatabaseSync(protective.path, { readOnly: true });
    try {
      const verification = verifyBackup(protectiveDb, protectiveSnapshot);
      if (!verification.ok) throw new Error(`PROTECTIVE_BACKUP_VERIFY_FAILED:${verification.mismatches.join(";")}`);
    } finally {
      protectiveSnapshot.close();
    }
    add("protective_backup", "PASS", "current target was snapshotted with VACUUM INTO and semantically verified", {
      path: protective.path,
      bytes: protective.bytes,
      sha256: hashFile(protective.path),
    });
  } catch (error) {
    add("protective_backup", "FAIL", error instanceof Error ? error.message.slice(0, 240) : "protective snapshot failed");
    try { protectiveDb?.close(); } catch { /* preserve original recovery error */ }
    return partial("RECOVERY_FAILED");
  } finally {
    try { protectiveDb?.close(); } catch { /* preserve the recovery result */ }
  }

  let lastInventory: ReturnType<typeof normalizeOwnerInventory>;
  try {
    lastInventory = normalizeOwnerInventory(ownerInspector(ownerPaths), ownerPaths);
  } catch {
    lastInventory = { complete: false, owners: [], observedAt: "", method: "UNKNOWN", limitations: ["final owner inspection failed"] };
  }
  const lastSidecars = [...sidecarsFor(target.canonicalPath), ...sidecarsFor(backup.canonicalPath)].filter((item) => item.exists);
  const lastTargetSha = hashFile(target.canonicalPath);
  if (!lastInventory.complete || lastInventory.owners.length > 0 || lastSidecars.length > 0 || lastTargetSha !== targetSha256) {
    add("final_safety_recheck", "BLOCKED", "owner inventory, sidecar state, or target fingerprint changed after the protective snapshot; no restore was attempted", {
      complete: lastInventory.complete,
      ownerCount: lastInventory.owners.length,
      sidecars: lastSidecars,
      targetSha256: lastTargetSha,
    });
    return { ...partial("RECOVERY_BLOCKED_TARGET_CHANGED"), protectiveBackupPath };
  }
  add("final_safety_recheck", "PASS", "owner inventory, sidecar state, and target fingerprint are unchanged after the protective snapshot");

  const stagedPath = join(dirname(target.canonicalPath), `.recovery-stage-${attemptId}.db`);
  try {
    copyFileSync(backup.canonicalPath, stagedPath, 1);
    if (hashFile(stagedPath).toLowerCase() !== backupSha256.toLowerCase()) throw new Error("STAGED_BACKUP_HASH_MISMATCH");
    renameSync(stagedPath, target.canonicalPath);
    const restoredFacts = readOnlyDatabase(target.canonicalPath);
    const restoredHash = hashFile(target.canonicalPath);
    if (restoredHash.toLowerCase() !== backupSha256.toLowerCase() || restoredFacts.integrity !== "ok" || restoredFacts.foreignKeyViolations !== 0) {
      throw new Error("RESTORED_TARGET_VERIFICATION_FAILED");
    }
    add("restored_target", "PASS", "restored target matches the verified backup digest and passes integrity/FK checks", {
      sha256: restoredHash,
      schemaVersion: restoredFacts.schemaVersion,
      protectiveBackupPath,
    });
    const report = makeReport(options, attemptId, checks, {
      targetPath: target.canonicalPath,
      backupPath: backup.canonicalPath,
      targetSha256: restoredHash,
      backupSha256,
      backupSchemaVersion: restoredFacts.schemaVersion,
      protectiveBackupPath,
    });
    report.status = "RECOVERY_COMPLETED";
    return report;
  } catch (error) {
    if (existsSync(stagedPath)) {
      try { unlinkSync(stagedPath); } catch { /* leave a visible artifact if cleanup is unavailable */ }
    }
    add("restored_target", "FAIL", error instanceof Error ? error.message.slice(0, 240) : "restore failed; protective snapshot was retained");
    return { ...partial("RECOVERY_FAILED"), protectiveBackupPath };
  }
}

