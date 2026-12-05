import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backupDatabase } from "./migrate-v2.ts";
import { SCHEMA_VERSION, type Store } from "./store.ts";

export interface DatabaseSnapshot {
  format: "blackbird-db-snapshot-v1";
  schemaVersion: number;
  sourceNodeId: string;
  cursor: string;
  sha256: string;
  bytes: number;
  databaseBase64: string;
}

export type SnapshotManifest = Omit<DatabaseSnapshot, "databaseBase64">;

function digest(data: Buffer): string { return createHash("sha256").update(data).digest("hex"); }

function sourceNodeId(db: DatabaseSync): string {
  const row = db.prepare("SELECT node_id FROM bb_node_identity WHERE singleton=1").get() as { node_id: string } | undefined;
  if (!row?.node_id) throw new Error("SNAPSHOT_NODE_ID_MISSING");
  return row.node_id;
}

function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations").get() as { version: number };
  return Number(row.version);
}

function validateDatabase(path: string): { db: DatabaseSync; version: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    if (integrity.integrity_check !== "ok") throw new Error("SNAPSHOT_INTEGRITY_FAILED");
    const version = schemaVersion(db);
    if (version !== SCHEMA_VERSION) throw new Error(`SNAPSHOT_SCHEMA_MISMATCH:${version}`);
    for (const table of ["records", "bb_change_log", "bb_tombstones", "bb_sync_peer_cursors"]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw new Error(`SNAPSHOT_TABLE_MISSING:${table}`);
    }
    return { db, version };
  } catch (error) { db.close(); throw error; }
}

/** Creates a standalone WAL-safe SQLite image and records its exact log cursor. */
export function createDatabaseSnapshot(store: Store): DatabaseSnapshot {
  const temp = join(dirname(store.path), `.blackbird-snapshot-${randomUUID()}.db`);
  mkdirSync(dirname(temp), { recursive: true });
  try {
    backupDatabase(store.db, temp);
    const bytes = readFileSync(temp);
    const checked = validateDatabase(temp);
    try {
      // Read the cursor from the copied image, not from the live handle. VACUUM
      // INTO has its own consistent read transaction; reading the live DB before
      // it could pair a pre-copy cursor with a post-copy image when a mutation
      // races the backup.
      const cursor = String((checked.db.prepare("SELECT CAST(COALESCE(MAX(log_seq),0) AS TEXT) AS cursor FROM bb_change_log").get() as { cursor: string }).cursor);
      // Both identity and cursor must come from the copied image.  Reading either
      // from the live connection could produce a manifest that does not describe
      // the bytes being transferred when a write races the backup.
      const sourceNode = sourceNodeId(checked.db);
      return { format: "blackbird-db-snapshot-v1", schemaVersion: SCHEMA_VERSION, sourceNodeId: sourceNode, cursor, sha256: digest(bytes), bytes: bytes.length, databaseBase64: bytes.toString("base64") };
    } finally { checked.db.close(); }
  } finally { if (existsSync(temp)) rmSync(temp, { force: true }); }
}

function decodeSnapshot(snapshot: DatabaseSnapshot): Buffer {
  if (!snapshot || snapshot.format !== "blackbird-db-snapshot-v1" || snapshot.schemaVersion !== SCHEMA_VERSION ||
      !/^\d+$/.test(snapshot.cursor) || !/^([a-f0-9]{64})$/.test(snapshot.sha256) || typeof snapshot.databaseBase64 !== "string") throw new Error("INVALID_SNAPSHOT");
  if (!Number.isSafeInteger(snapshot.bytes) || snapshot.bytes < 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(snapshot.databaseBase64) || snapshot.databaseBase64.length % 4 !== 0) throw new Error("INVALID_SNAPSHOT");
  const bytes = Buffer.from(snapshot.databaseBase64, "base64");
  if (bytes.length !== snapshot.bytes || digest(bytes) !== snapshot.sha256) throw new Error("SNAPSHOT_CHECKSUM_MISMATCH");
  return bytes;
}

/** Restores only an empty/new target. Existing data is never silently replaced. */
export function restoreDatabaseSnapshot(targetPath: string, snapshot: DatabaseSnapshot, targetNodeId: string): { backupPath: string | null; replayAfter: string } {
  const bytes = decodeSnapshot(snapshot);
  const stagedSource = `${targetPath}.snapshot-${randomUUID()}`;
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(stagedSource, bytes, { flag: "wx" });
  try {
    const checked = validateDatabase(stagedSource);
    try {
      const copiedNode = sourceNodeId(checked.db);
      const copiedCursor = String((checked.db.prepare("SELECT CAST(COALESCE(MAX(log_seq),0) AS TEXT) AS cursor FROM bb_change_log").get() as { cursor: string }).cursor);
      if (copiedNode !== snapshot.sourceNodeId || copiedCursor !== BigInt(snapshot.cursor).toString()) throw new Error("SNAPSHOT_MANIFEST_MISMATCH");
    } finally { checked.db.close(); }
  } finally { if (existsSync(stagedSource)) rmSync(stagedSource, { force: true }); }
  const target = targetPath;
  let backupPath: string | null = null;
  if (existsSync(target)) {
    const existing = new DatabaseSync(target);
    try {
      const rows = Number((existing.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='records'").get() as { count: number }).count);
      const records = rows ? Number((existing.prepare("SELECT COUNT(*) AS count FROM records").get() as { count: number }).count) : 0;
      if (records > 0) throw new Error("SNAPSHOT_TARGET_NOT_EMPTY");
    } finally { existing.close(); }
    backupPath = `${target}.pre-restore-${randomUUID()}`;
    renameSync(target, backupPath);
  }
  mkdirSync(dirname(target), { recursive: true });
  const staged = `${target}.staged-${randomUUID()}`;
  try {
    writeFileSync(staged, bytes, { flag: "wx" });
    const checked = validateDatabase(staged);
    checked.db.close();
    renameSync(staged, target);
    const restored = new DatabaseSync(target);
    try {
      restored.prepare("UPDATE bb_node_identity SET node_id=?, last_seen_at=? WHERE singleton=1").run(targetNodeId, new Date().toISOString());
    } finally { restored.close(); }
    return { backupPath, replayAfter: snapshot.cursor };
  } catch (error) {
    if (existsSync(staged)) rmSync(staged, { force: true });
    if (!existsSync(target) && backupPath && existsSync(backupPath)) renameSync(backupPath, target);
    throw error;
  }
}

/** Restore a downloaded snapshot file without materialising the database in a JSON object. */
export function restoreDatabaseSnapshotFile(targetPath: string, manifest: SnapshotManifest, stagedSourcePath: string, targetNodeId: string): { backupPath: string | null; replayAfter: string } {
  if (!manifest || manifest.format !== "blackbird-db-snapshot-v1" || manifest.schemaVersion !== SCHEMA_VERSION ||
      !/^\d+$/.test(manifest.cursor) || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !existsSync(stagedSourcePath)) throw new Error("INVALID_SNAPSHOT");
  if (!Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 || !manifest.sourceNodeId) throw new Error("INVALID_SNAPSHOT");
  const bytes = readFileSync(stagedSourcePath);
  if (bytes.length !== manifest.bytes || digest(bytes) !== manifest.sha256) throw new Error("SNAPSHOT_CHECKSUM_MISMATCH");
  const checked = validateDatabase(stagedSourcePath);
  const copiedNode = sourceNodeId(checked.db);
  const copiedCursor = String((checked.db.prepare("SELECT CAST(COALESCE(MAX(log_seq),0) AS TEXT) AS cursor FROM bb_change_log").get() as { cursor: string }).cursor);
  checked.db.close();
  if (copiedNode !== manifest.sourceNodeId || copiedCursor !== BigInt(manifest.cursor).toString()) throw new Error("SNAPSHOT_MANIFEST_MISMATCH");
  let backupPath: string | null = null;
  if (existsSync(targetPath)) {
    if (existsSync(`${targetPath}-wal`) || existsSync(`${targetPath}-shm`)) throw new Error("SNAPSHOT_TARGET_ACTIVE");
    const existing = new DatabaseSync(targetPath);
    try {
      const hasRecords = Boolean(existing.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get());
      const count = hasRecords ? Number((existing.prepare("SELECT COUNT(*) AS count FROM records").get() as { count: number }).count) : 0;
      if (count > 0) throw new Error("SNAPSHOT_TARGET_NOT_EMPTY");
    } finally { existing.close(); }
    backupPath = `${targetPath}.pre-restore-${randomUUID()}`;
    renameSync(targetPath, backupPath);
  }
  const staged = `${targetPath}.staged-${randomUUID()}`;
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(stagedSourcePath, staged);
    const finalCheck = validateDatabase(staged); finalCheck.db.close();
    renameSync(staged, targetPath);
    const restored = new DatabaseSync(targetPath);
    try { restored.prepare("UPDATE bb_node_identity SET node_id=?, last_seen_at=? WHERE singleton=1").run(targetNodeId, new Date().toISOString()); }
    finally { restored.close(); }
    return { backupPath, replayAfter: manifest.cursor };
  } catch (error) {
    if (existsSync(staged)) rmSync(staged, { force: true });
    if (!existsSync(targetPath) && backupPath && existsSync(backupPath)) renameSync(backupPath, targetPath);
    throw error;
  }
}
