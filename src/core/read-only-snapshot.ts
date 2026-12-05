import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { BlackBirdError } from "./store.ts";

export interface ReadOnlySnapshotInput {
  path: string;
  uriMode: "immutable=1" | "mode=ro";
  cleanup: (() => void) | null;
}

function validateWalHeader(path: string): void {
  const wal = readFileSync(path);
  const unsafe = (reason: string): never => {
    throw new BlackBirdError("READ_SNAPSHOT_UNSAFE", "the WAL sidecar is malformed; refusing a read-only snapshot", { path, reason });
  };
  if (wal.length < 32) unsafe("header_truncated");

  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) unsafe("magic_invalid");
  if (wal.readUInt32BE(4) !== 3007000) unsafe("version_unsupported");
  const pageSize = wal.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) unsafe("page_size_invalid");
}

/**
 * Prepare a consistent SQLite image without opening the live source. Node 24's
 * DatabaseSync exposes SQLite's serialize API but not sqlite3_backup; copy the
 * DB and active WAL with their share-compatible handles, let SQLite read that
 * pair, then serialize the logical image and open it immutable. We never hash
 * or require unchanged source metadata: concurrent writers may append or
 * checkpoint while this operation runs. A malformed or unusable copied pair
 * is retried and never exposed as a snapshot.
 */
export function prepareReadOnlySnapshotInput(path: string): ReadOnlySnapshotInput {
  const source = resolve(path);
  if (!existsSync(source)) throw new BlackBirdError("READ_SNAPSHOT_DB_MISSING", "the selected SQLite database does not exist", { path: source });
  const walPath = `${source}-wal`;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshotDir = mkdtempSync(join(tmpdir(), "bbdb-read-snapshot-"));
    const copiedPath = join(snapshotDir, "input.db");
    const snapshotPath = join(snapshotDir, "blackbird.db");
    let copiedDb: DatabaseSync | null = null;
    let snapshotDb: DatabaseSync | null = null;
    try {
      let walActive = false;
      try {
        walActive = statSync(walPath).size > 0;
      } catch { /* The source may be a checkpointed database without a WAL. */ }
      if (walActive) validateWalHeader(walPath);
      copyFileSync(source, copiedPath);
      if (walActive) copyFileSync(walPath, `${copiedPath}-wal`);
      copiedDb = new DatabaseSync(`${pathToFileURL(copiedPath).href}?mode=ro`, { readOnly: true });
      const image = copiedDb.serialize();
      copiedDb.close();
      copiedDb = null;
      writeFileSync(snapshotPath, Buffer.from(image), { flag: "wx" });
      snapshotDb = new DatabaseSync(`${pathToFileURL(snapshotPath).href}?immutable=1`, { readOnly: true });
      const quick = snapshotDb.prepare("PRAGMA quick_check").get() as { quick_check?: unknown } | undefined;
      if (quick?.quick_check !== "ok") {
        throw new BlackBirdError("READ_SNAPSHOT_UNSAFE", "SQLite rejected the serialized snapshot", {
          path: snapshotPath,
          reason: "sqlite_quick_check_failed",
        });
      }
      snapshotDb.close();
      snapshotDb = null;
      return {
        path: snapshotPath,
        uriMode: "immutable=1",
        cleanup: () => rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      };
    } catch (error) {
      lastError = error;
      try { copiedDb?.close(); } catch { /* Preserve the original snapshot failure. */ }
      try { snapshotDb?.close(); } catch { /* Preserve the original snapshot failure. */ }
    }
    try { rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    catch (error) { lastError = error; }
  }
  throw new BlackBirdError("READ_SNAPSHOT_UNSAFE", "SQLite could not serialize a consistent read-only snapshot", {
    path: source,
    reason: lastError instanceof Error ? lastError.name : "snapshot_failed",
  });
}

export function readonlySqliteUrl(input: ReadOnlySnapshotInput): string {
  return `${pathToFileURL(input.path).href}?${input.uriMode}`;
}
