import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runMigrationRecovery, type MigrationRecoveryOptions } from "../src/core/migration-recovery.ts";

const RECOVERY_CLI = fileURLToPath(new URL("../scripts/migration-recovery.ts", import.meta.url));

type Inventory = {
  observedAt: string;
  method: string;
  complete: boolean;
  limitations: string[];
  files: Array<{ path: string; exists: boolean | null; status: "OWNERS_REPORTED" | "NO_OWNERS_REPORTED" | "NOT_MEASURED"; owners: Array<Record<string, unknown>> }>;
};

function fixture(): { root: string; target: string; backup: string; targetBytes: Buffer; backupBytes: Buffer; backupSha256: string } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-migration-recovery-disposable-"));
  const target = join(root, "target.db");
  const backup = join(root, "backup.db");
  const db = new DatabaseSync(target);
  db.exec("CREATE TABLE sample(value TEXT NOT NULL); INSERT INTO sample VALUES ('target state');");
  db.close();
  const source = new DatabaseSync(target);
  source.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  source.close();
  const targetBytes = readFileSync(target);
  const backupBytes = readFileSync(backup);
  return { root, target, backup, targetBytes, backupBytes, backupSha256: createHash("sha256").update(backupBytes).digest("hex") };
}

function options(fx: ReturnType<typeof fixture>, overrides: Partial<MigrationRecoveryOptions> = {}): MigrationRecoveryOptions {
  return { dbPath: fx.target, backupPath: fx.backup, scope: "disposable", expectedBackupSha256: fx.backupSha256, ...overrides };
}

function completeNoOwnerInventory(paths: readonly string[]): Inventory {
  return {
    observedAt: new Date().toISOString(),
    method: "TEST_ONLY_EXPLICIT_COMPLETE_INVENTORY",
    complete: true,
    limitations: [],
    files: paths.map((path) => ({ path, exists: existsSync(path), status: "NO_OWNERS_REPORTED", owners: [] })),
  };
}

function stoppedWorkerState(): { status: "STOPPED"; detail: string } {
  return { status: "STOPPED", detail: "disposable test fixture confirms no worker process was started" };
}

test("recovery dry-run is read-only and returns a target fingerprint", () => {
  const fx = fixture();
  try {
    const report = runMigrationRecovery(options(fx), { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState });
    assert.equal(report.status, "RECOVERY_READY");
    assert.equal(report.mode, "DRY_RUN");
    assert.equal(report.targetSha256, createHash("sha256").update(fx.targetBytes).digest("hex"));
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
    assert.deepEqual(readFileSync(fx.backup), fx.backupBytes);
    assert.equal(report.protectiveBackupPath && existsSync(report.protectiveBackupPath), false);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("incomplete, missing-path, or owned inventories fail closed", () => {
  const fx = fixture();
  try {
    const incomplete = runMigrationRecovery(options(fx), { inspectFileOwners: (paths) => ({ ...completeNoOwnerInventory(paths), complete: false }) });
    assert.equal(incomplete.status, "RECOVERY_BLOCKED_UNKNOWN_OWNER");
    const missingPath = runMigrationRecovery(options(fx), { inspectFileOwners: (paths) => ({ ...completeNoOwnerInventory(paths), files: [] }) });
    assert.equal(missingPath.status, "RECOVERY_BLOCKED_UNKNOWN_OWNER");
    const owned = runMigrationRecovery(options(fx), { inspectFileOwners: (paths) => {
      const inventory = completeNoOwnerInventory(paths);
      inventory.files[0] = { path: paths[0]!, exists: true, status: "OWNERS_REPORTED", owners: [{ pid: 43, access: "READ" }] };
      return inventory;
    } });
    assert.equal(owned.status, "RECOVERY_BLOCKED_ACTIVE_OWNER");
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("sidecars and a wrong backup digest block recovery without changing either image", () => {
  const fx = fixture();
  try {
    writeFileSync(`${fx.target}-wal`, "sidecar");
    const sidecar = runMigrationRecovery(options(fx), { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState });
    assert.equal(sidecar.status, "RECOVERY_BLOCKED_SIDECAR");
    rmSync(`${fx.target}-wal`);
    const wrongHash = runMigrationRecovery(options(fx, { expectedBackupSha256: "0".repeat(64) }), { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState });
    assert.equal(wrongHash.status, "RECOVERY_BLOCKED_INVALID_PATH");
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
    assert.deepEqual(readFileSync(fx.backup), fx.backupBytes);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("corrupted backup, same-file paths, wrong target confirmation, and stale target fingerprint all block", () => {
  const fx = fixture();
  try {
    const inventory = { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState };
    const corruptBytes = Buffer.from("not a SQLite database\n", "utf8");
    writeFileSync(fx.backup, corruptBytes);
    const corruptHash = createHash("sha256").update(corruptBytes).digest("hex");
    const corrupt = runMigrationRecovery(options(fx, { expectedBackupSha256: corruptHash }), inventory);
    assert.equal(corrupt.status, "RECOVERY_BLOCKED_INVALID_PATH");
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
    assert.deepEqual(readFileSync(fx.backup), corruptBytes);

    writeFileSync(fx.backup, fx.backupBytes);
    const sameFile = runMigrationRecovery(options(fx, { backupPath: fx.target }), inventory);
    assert.equal(sameFile.status, "RECOVERY_BLOCKED_INVALID_PATH");

    const currentTargetHash = createHash("sha256").update(fx.targetBytes).digest("hex");
    const wrongTarget = runMigrationRecovery(options(fx, {
      apply: true,
      confirmTargetPath: join(fx.root, "different-target.db"),
      confirmBackupSha256: fx.backupSha256,
      expectedTargetSha256: currentTargetHash,
    }), inventory);
    assert.equal(wrongTarget.status, "RECOVERY_BLOCKED_CONFIRMATION");

    const staleFingerprint = runMigrationRecovery(options(fx, {
      apply: true,
      confirmTargetPath: fx.target,
      confirmBackupSha256: fx.backupSha256,
      expectedTargetSha256: "0".repeat(64),
    }), inventory);
    assert.equal(staleFingerprint.status, "RECOVERY_BLOCKED_TARGET_CHANGED");
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
    assert.deepEqual(readFileSync(fx.backup), fx.backupBytes);
    assert.equal(existsSync(join(fx.root, `recovery-protective-${wrongTarget.attemptId}.db`)), false);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("recovery CLI remains blocked by incomplete owners and unmeasured worker state", () => {
  const fx = fixture();
  try {
    const run = (extra: string[]) => spawnSync(process.execPath, [
      RECOVERY_CLI,
      "--db", fx.target,
      "--backup", fx.backup,
      "--scope", "disposable",
      "--backup-sha256", fx.backupSha256,
      ...extra,
    ], { cwd: process.cwd(), encoding: "utf8", windowsHide: true, timeout: 15_000 });

    const dryRun = run(["--dry-run"]);
    assert.equal(dryRun.status, 2, dryRun.stderr);
    assert.equal((JSON.parse(dryRun.stdout) as { status: string }).status, "RECOVERY_BLOCKED_UNKNOWN_OWNER");

    const apply = run([
      "--apply",
      "--confirm-target", fx.target,
      "--confirm-backup-sha256", fx.backupSha256,
      "--expected-target-sha256", createHash("sha256").update(fx.targetBytes).digest("hex"),
    ]);
    assert.equal(apply.status, 2, apply.stderr);
    assert.equal((JSON.parse(apply.stdout) as { status: string }).status, "RECOVERY_BLOCKED_UNKNOWN_WORKER");
    assert.deepEqual(readFileSync(fx.target), fx.targetBytes);
    assert.deepEqual(readFileSync(fx.backup), fx.backupBytes);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("explicit confirmed recovery is limited to disposable fixture and retains a protective copy", () => {
  const fx = fixture();
  try {
    const changed = new DatabaseSync(fx.target);
    changed.exec("INSERT INTO sample(value) VALUES ('committed after backup');");
    changed.close();
    const changedTargetSha256 = createHash("sha256").update(readFileSync(fx.target)).digest("hex");
    const dryRun = runMigrationRecovery(options(fx), { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState });
    assert.equal(dryRun.status, "RECOVERY_READY");
    const report = runMigrationRecovery(options(fx, {
      apply: true,
      confirmTargetPath: fx.target,
      confirmBackupSha256: fx.backupSha256,
      expectedTargetSha256: changedTargetSha256,
    }), { inspectFileOwners: completeNoOwnerInventory, inspectWorkerState: stoppedWorkerState });
    assert.equal(report.status, "RECOVERY_COMPLETED");
    assert.deepEqual(readFileSync(fx.target), fx.backupBytes);
    assert.ok(report.protectiveBackupPath && existsSync(report.protectiveBackupPath));
    const protective = new DatabaseSync(report.protectiveBackupPath! , { readOnly: true });
    try {
      const row = protective.prepare("SELECT COUNT(*) AS count FROM sample WHERE value='committed after backup'").get() as { count: number };
      assert.equal(row.count, 1);
    } finally { protective.close(); }
    const unmeasuredWorker = runMigrationRecovery(options(fx, {
      apply: true,
      confirmTargetPath: fx.target,
      confirmBackupSha256: fx.backupSha256,
      expectedTargetSha256: createHash("sha256").update(fx.backupBytes).digest("hex"),
    }), { inspectFileOwners: completeNoOwnerInventory });
    assert.equal(unmeasuredWorker.status, "RECOVERY_BLOCKED_UNKNOWN_WORKER");
    const wrongScope = runMigrationRecovery(options(fx, { scope: "production", apply: true }), { inspectFileOwners: completeNoOwnerInventory });
    assert.equal(wrongScope.status, "RECOVERY_BLOCKED_WRONG_SCOPE");
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});
