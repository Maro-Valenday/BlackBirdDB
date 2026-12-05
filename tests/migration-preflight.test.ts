import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MIGRATIONS } from "../src/core/store.ts";
import { formatMigrationPreflightJson, runMigrationPreflight, type MigrationPreflightEvidence } from "../src/core/migration-preflight.ts";
import { inspectSqliteFileOwners } from "../src/core/sqlite-file-ownership.ts";

function fixture(version: 21 | 22 | 23): { root: string; dbPath: string; backupPath: string } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-migration-preflight-disposable-"));
  const dbPath = join(root, `schema-v${version}.db`);
  const backupPath = join(root, "future-backup.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= version)) {
    db.exec("BEGIN IMMEDIATE");
    migration.up(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?,?)").run(migration.version, new Date().toISOString());
    db.exec("COMMIT");
  }
  db.close();
  return { root, dbPath, backupPath };
}

function disposableEvidence(dbPath: string): MigrationPreflightEvidence {
  const paths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
  return {
    ownerInventory: {
      observedAt: new Date().toISOString(),
      method: "synthetic disposable test evidence",
      complete: true,
      limitations: ["synthetic evidence; not a process inventory result"],
      files: paths.map((path) => ({ path, exists: existsSync(path), status: "NO_OWNERS_REPORTED", owners: [] })),
    },
    activeWriters: "NONE",
    workerState: "STOPPED",
    leaseState: "NONE",
  };
}

test("preflight accepts a disposable V21 source and marks it ready for migration", () => {
  const fx = fixture(21);
  try {
    const report = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath, expectedSourceVersion: 21 }, disposableEvidence(fx.dbPath));
    assert.equal(report.status, "PASS");
    assert.equal(report.readyForMigration, true);
    assert.deepEqual(report.pendingVersions, [22, 23]);
    assert.equal(report.readyForActivation, false);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("preflight accepts a disposable V22 source and schedules additive V23 migration", () => {
  const fx = fixture(22);
  try {
    const report = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath, expectedSourceVersion: 22 }, disposableEvidence(fx.dbPath));
    assert.equal(report.status, "PASS");
    assert.equal(report.readyForMigration, true);
    assert.equal(report.readyForActivation, false);
    assert.deepEqual(report.pendingVersions, [23]);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("preflight fails closed for malformed files and production-like paths", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-migration-preflight-disposable-"));
  const malformed = join(root, "not-a-db.db");
  writeFileSync(malformed, "not sqlite", "utf8");
  const valid = fixture(21);
  const productionPath = join(root, "production", "blackbird.db");
  const productionBackup = join(root, "production", "future-backup.db");
  mkdirSync(join(root, "production"), { recursive: true });
  copyFileSync(valid.dbPath, productionPath);
  try {
    const malformedReport = runMigrationPreflight({ scope: "disposable", dbPath: malformed, backupPath: join(root, "backup.db") }, disposableEvidence(malformed));
    assert.equal(malformedReport.status, "FAIL");
    const productionReport = runMigrationPreflight({ scope: "production", dbPath: productionPath, backupPath: productionBackup });
    assert.equal(productionReport.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");
    assert.equal(productionReport.currentVersion, null);
    assert.equal(productionReport.counts.length, 0);
    for (const name of ["DB_OWNER_IDENTIFIED", "WRITER_OWNER_IDENTIFIED", "ALL_REQUIRED_OWNERS_IDENTIFIED", "ACTIVE_WRITERS_CONFIRMED", "WORKER_STATE_CONFIRMED", "LEASE_STATE_CONFIRMED", "QUIESCENCE_CONFIRMED"]) {
      assert.notEqual(productionReport.checks.find((item) => item.name === name)?.status, "PASS", `${name} must not be inferred`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(valid.root, { recursive: true, force: true });
  }
});

test("preflight rejects an existing backup, missing parent, and insufficient space", () => {
  const fx = fixture(21);
  try {
    writeFileSync(fx.backupPath, "existing", "utf8");
    const existing = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath }, disposableEvidence(fx.dbPath));
    assert.equal(existing.status, "BLOCKED");
    const missingParent = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: join(fx.root, "missing", "backup.db") }, disposableEvidence(fx.dbPath));
    assert.equal(missingParent.status, "BLOCKED");
    const insufficient = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: join(fx.root, "backup-3.db"), minFreeBytes: Number.MAX_SAFE_INTEGER }, disposableEvidence(fx.dbPath));
    assert.equal(insufficient.status, "BLOCKED");
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("preflight blocks WAL/SHM uncertainty and emits safe JSON", () => {
  const fx = fixture(21);
  try {
    writeFileSync(`${fx.dbPath}-wal`, "active", "utf8");
    const report = runMigrationPreflight({ scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath }, disposableEvidence(fx.dbPath));
    assert.equal(report.status, "PREFLIGHT_BLOCKED_QUIESCENCE_UNPROVEN");
    const parsed = JSON.parse(formatMigrationPreflightJson(report)) as { status: string; reasons: string[] };
    assert.equal(parsed.status, "PREFLIGHT_BLOCKED_QUIESCENCE_UNPROVEN");
    assert.ok(parsed.reasons.some((reason) => reason.includes("QUIESCENCE_CONFIRMED")));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("Restart Manager inventory is advisory and never claims complete handle coverage", () => {
  const fx = fixture(21);
  try {
    const inventory = inspectSqliteFileOwners([fx.dbPath, `${fx.dbPath}-wal`, `${fx.dbPath}-shm`, `${fx.dbPath}-journal`]);
    assert.equal(inventory.complete, false);
    assert.ok(inventory.method.includes("Restart Manager"));
    assert.equal(inventory.files.length, 4);
    for (const file of inventory.files) {
      assert.ok(["NOT_MEASURED", "NO_OWNERS_REPORTED", "OWNERS_REPORTED"].includes(file.status));
      assert.ok(file.owners.every((owner) => owner.access === "UNKNOWN"));
    }
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("unknown worker or lease state maps to the unknown-owner blocker", () => {
  const fx = fixture(21);
  try {
    const known = disposableEvidence(fx.dbPath);
    const unknownWorker = runMigrationPreflight(
      { scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath },
      { ...known, workerState: "NOT_MEASURED" },
    );
    assert.equal(unknownWorker.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");

    const unknownLease = runMigrationPreflight(
      { scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath },
      { ...known, leaseState: "NOT_MEASURED" },
    );
    assert.equal(unknownLease.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test("unknown owner access and contradictory handle inventories map to the unknown-owner blocker", () => {
  const fx = fixture(21);
  try {
    const known = disposableEvidence(fx.dbPath);
    const owner = {
      pid: 12345,
      processName: "node.exe",
      executablePath: "C:\\Programms\\nodejs\\node.exe",
      parentProcessId: 1,
      creationTime: "2026-11-19T00:00:00.000Z",
      access: "UNKNOWN" as const,
    };
    const unknownAccess = runMigrationPreflight(
      { scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath },
      {
        ...known,
        ownerInventory: {
          ...known.ownerInventory,
          files: known.ownerInventory.files.map((file, index) => index === 0
            ? { ...file, status: "OWNERS_REPORTED", owners: [owner] }
            : file),
        },
      },
    );
    assert.equal(unknownAccess.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");
    assert.equal(unknownAccess.checks.find((item) => item.name === "WRITER_OWNER_IDENTIFIED")?.status, "NOT_MEASURED");
    assert.equal(unknownAccess.checks.find((item) => item.name === "ACTIVE_WRITERS_CONFIRMED")?.status, "NOT_MEASURED");

    const missingAccessOwner = { ...owner } as Record<string, unknown>;
    delete missingAccessOwner.access;
    const missingAccess = runMigrationPreflight(
      { scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath },
      {
        ...known,
        ownerInventory: {
          ...known.ownerInventory,
          files: known.ownerInventory.files.map((file, index) => index === 0
            ? { ...file, status: "OWNERS_REPORTED", owners: [missingAccessOwner] as never }
            : file),
        },
      },
    );
    assert.equal(missingAccess.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");

    const contradictory = runMigrationPreflight(
      { scope: "disposable", dbPath: fx.dbPath, backupPath: fx.backupPath },
      {
        ...known,
        ownerInventory: {
          ...known.ownerInventory,
          files: known.ownerInventory.files.map((file, index) => index === 0
            ? { ...file, status: "OWNERS_REPORTED", owners: [] }
            : file),
        },
      },
    );
    assert.equal(contradictory.status, "PREFLIGHT_BLOCKED_UNKNOWN_OWNER");
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});
