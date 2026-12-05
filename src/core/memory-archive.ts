import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { backupDatabase } from "./migrate-v2.ts";
import { prepareReadOnlySnapshotInput, readonlySqliteUrl } from "./read-only-snapshot.ts";
import { assertSchemaReady, BlackBirdError, SCHEMA_VERSION } from "./store.ts";
import { canonicalJson } from "./text.ts";

export const MEMORY_ARCHIVE_FORMAT = "blackbirddb-memory-archive-v1";
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;

interface ArchiveManifest {
  format: typeof MEMORY_ARCHIVE_FORMAT;
  format_version: 1;
  archive_id: string;
  created_at: string;
  source: { schema_version: number; record_count: number; record_ids: string[]; record_ids_sha256: string };
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

interface ZipItem { name: string; data: Buffer; }

function sha256(data: Uint8Array | string): string { return createHash("sha256").update(data).digest("hex"); }

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function zipArchive(items: readonly ZipItem[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name, "utf8");
    const compressed = deflateRawSync(item.data, { level: 6 });
    const checksum = crc32(item.data);
    if (name.length > 0xffff || item.data.length > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) throw new Error("ARCHIVE_ZIP64_UNSUPPORTED");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(ZIP_LOCAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(item.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, name, compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(ZIP_CENTRAL, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(8, 10);
    record.writeUInt16LE(0, 12);
    record.writeUInt16LE(0, 14);
    record.writeUInt32LE(checksum, 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(item.data.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += header.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(central);
  if (items.length > 0xffff || centralBytes.length > 0xffffffff || offset > 0xffffffff) throw new Error("ARCHIVE_ZIP64_UNSUPPORTED");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(ZIP_END, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...local, centralBytes, end]);
}

function safeEntryName(name: string): boolean {
  if (name === "" || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/u.test(name)) return false;
  return !name.split("/").some((part) => part === "" || part === "." || part === "..");
}

function unzipArchive(bytes: Buffer): Map<string, Buffer> {
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE_BYTES) throw new Error("ARCHIVE_SIZE_INVALID");
  let endOffset = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at -= 1) {
    if (bytes.readUInt32LE(at) === ZIP_END && at + 22 + bytes.readUInt16LE(at + 20) === bytes.length) { endOffset = at; break; }
  }
  if (endOffset < 0) throw new Error("ARCHIVE_DIRECTORY_MISSING");
  const totalEntries = bytes.readUInt16LE(endOffset + 10);
  const centralSize = bytes.readUInt32LE(endOffset + 12);
  const centralOffset = bytes.readUInt32LE(endOffset + 16);
  if (bytes.readUInt16LE(endOffset + 8) !== totalEntries || totalEntries > 32 || centralOffset + centralSize !== endOffset) throw new Error("ARCHIVE_DIRECTORY_INVALID");
  const entries = new Map<string, Buffer>();
  const localSpans: Array<{ start: number; end: number }> = [];
  let totalUncompressed = 0;
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > endOffset || bytes.readUInt32LE(cursor) !== ZIP_CENTRAL) throw new Error("ARCHIVE_DIRECTORY_INVALID");
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const expectedCrc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const centralEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (centralEnd > endOffset || bytes.readUInt16LE(cursor + 6) !== 20 || (flags & ~0x0800) !== 0 || method !== 8 || uncompressedSize > MAX_ARCHIVE_BYTES) throw new Error("ARCHIVE_ENTRY_UNSUPPORTED");
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    if (!safeEntryName(name) || entries.has(name)) throw new Error("ARCHIVE_ENTRY_PATH_INVALID");
    if (localOffset + 30 > centralOffset || bytes.readUInt32LE(localOffset) !== ZIP_LOCAL) throw new Error("ARCHIVE_LOCAL_HEADER_INVALID");
    const localVersion = bytes.readUInt16LE(localOffset + 4);
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localCrc = bytes.readUInt32LE(localOffset + 14);
    const localCompressedSize = bytes.readUInt32LE(localOffset + 18);
    const localUncompressedSize = bytes.readUInt32LE(localOffset + 22);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    const localEnd = localOffset + 30 + localNameLength + localExtraLength + compressedSize;
    if (localVersion !== 20 || localFlags !== flags || localMethod !== method || localCrc !== expectedCrc || localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize
        || localNameLength !== nameLength || !bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes) || dataEnd > centralOffset
        || localSpans.some((span) => localOffset < span.end && localEnd > span.start)) throw new Error("ARCHIVE_LOCAL_HEADER_INVALID");
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ARCHIVE_BYTES) throw new Error("ARCHIVE_UNCOMPRESSED_SIZE_INVALID");
    const data = inflateRawSync(bytes.subarray(dataStart, dataEnd), { maxOutputLength: MAX_ARCHIVE_BYTES });
    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc) throw new Error("ARCHIVE_ENTRY_CHECKSUM_INVALID");
    entries.set(name, data);
    localSpans.push({ start: localOffset, end: localEnd });
    cursor = centralEnd;
  }
  if (cursor !== endOffset) throw new Error("ARCHIVE_DIRECTORY_INVALID");
  return entries;
}

function recordInventory(db: DatabaseSync): { recordIds: string[]; idsHash: string } {
  const ids = (db.prepare("SELECT id FROM records ORDER BY id").all() as Array<{ id: unknown }>).map((row) => String(row.id));
  return { recordIds: ids, idsHash: sha256(canonicalJson(ids)) };
}

function validateDatabaseFile(path: string): { schemaVersion: number; recordIds: string[]; idsHash: string } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assertSchemaReady(db, path);
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
    if (integrity?.integrity_check !== "ok") throw new Error("ARCHIVE_DATABASE_INTEGRITY_FAILED");
    const inventory = recordInventory(db);
    return { schemaVersion: SCHEMA_VERSION, recordIds: inventory.recordIds, idsHash: inventory.idsHash };
  } finally { db.close(); }
}

function validatedArchive(path: string): { manifest: ArchiveManifest; database: Buffer } {
  const archivePath = resolve(path);
  if (!existsSync(archivePath) || !lstatSync(archivePath).isFile()) throw new Error("ARCHIVE_NOT_FOUND");
  const bytes = readFileSync(archivePath);
  const entries = unzipArchive(bytes);
  if (entries.size !== 2 || !entries.has("manifest.json") || !entries.has("blackbird.db")) throw new Error("ARCHIVE_CONTENTS_INVALID");
  let manifest: ArchiveManifest;
  try { manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as ArchiveManifest; }
  catch { throw new Error("ARCHIVE_MANIFEST_INVALID"); }
  if (manifest.format !== MEMORY_ARCHIVE_FORMAT || manifest.format_version !== 1 || !/^archive_[a-f0-9]{24}$/u.test(manifest.archive_id)
      || !Number.isFinite(Date.parse(manifest.created_at)) || !Number.isInteger(manifest.source?.schema_version)
      || !Number.isInteger(manifest.source?.record_count) || manifest.source.record_count < 0
      || !Array.isArray(manifest.source?.record_ids) || !manifest.source.record_ids.every((id) => typeof id === "string")
      || manifest.source.record_count !== manifest.source.record_ids.length
      || !/^[a-f0-9]{64}$/u.test(manifest.source?.record_ids_sha256 ?? "")
      || !Array.isArray(manifest.files) || manifest.files.length !== 1 || manifest.files[0]?.path !== "blackbird.db"
      || !Number.isSafeInteger(manifest.files[0]?.bytes) || !/^[a-f0-9]{64}$/u.test(manifest.files[0]?.sha256 ?? "")) throw new Error("ARCHIVE_MANIFEST_INVALID");
  const database = entries.get("blackbird.db")!;
  const file = manifest.files[0]!;
  if (file.bytes !== database.length || file.sha256 !== sha256(database) || manifest.archive_id !== `archive_${file.sha256.slice(0, 24)}`
      || manifest.source.record_ids_sha256 !== sha256(canonicalJson(manifest.source.record_ids))) throw new Error("ARCHIVE_FILE_CHECKSUM_INVALID");
  const tempDir = mkdtempSync(join(tmpdir(), "bbdb-archive-verify-"));
  const tempDb = join(tempDir, "blackbird.db");
  try {
    writeFileSync(tempDb, database, { flag: "wx" });
    const info = validateDatabaseFile(tempDb);
    if (info.schemaVersion !== manifest.source.schema_version || info.recordIds.length !== manifest.source.record_count
        || info.idsHash !== manifest.source.record_ids_sha256 || canonicalJson(info.recordIds) !== canonicalJson(manifest.source.record_ids)) throw new Error("ARCHIVE_SOURCE_MANIFEST_MISMATCH");
    return { manifest, database };
  } finally { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
}

export function createMemoryArchive(dbPath: string, archivePath: string, now = new Date()): Record<string, unknown> {
  const source = resolve(dbPath);
  const target = resolve(archivePath);
  if (source === target || ["-wal", "-shm", "-journal"].some((suffix) => source + suffix === target)) throw new Error("ARCHIVE_TARGET_IS_SOURCE");
  if (existsSync(target)) throw new Error("ARCHIVE_TARGET_EXISTS");
  mkdirSync(dirname(target), { recursive: true });
  const readInput = prepareReadOnlySnapshotInput(source);
  const tempDir = mkdtempSync(join(tmpdir(), "bbdb-archive-create-"));
  const backupPath = join(tempDir, "blackbird.db");
  let db: DatabaseSync | null = null;
  const tempArchive = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`);
  try {
    // VACUUM INTO requires a writable handle. This one is confined to the
    // checked temporary database/WAL copy, never the selected primary database.
    db = new DatabaseSync(readInput.path);
    assertSchemaReady(db, source);
    backupDatabase(db, backupPath);
    const inventoryDb = new DatabaseSync(backupPath, { readOnly: true });
    let recordIds: string[];
    let idsHash: string;
    try {
      const integrity = inventoryDb.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
      if (integrity?.integrity_check !== "ok") throw new Error("ARCHIVE_DATABASE_INTEGRITY_FAILED");
      const inventory = recordInventory(inventoryDb);
      recordIds = inventory.recordIds;
      idsHash = inventory.idsHash;
    } finally { inventoryDb.close(); }
    const database = readFileSync(backupPath);
    if (database.length > MAX_ARCHIVE_BYTES) throw new Error("ARCHIVE_DATABASE_TOO_LARGE");
    const databaseHash = sha256(database);
    const manifest: ArchiveManifest = {
      format: MEMORY_ARCHIVE_FORMAT,
      format_version: 1,
      archive_id: `archive_${databaseHash.slice(0, 24)}`,
      created_at: now.toISOString(),
      source: { schema_version: SCHEMA_VERSION, record_count: recordIds.length, record_ids: recordIds, record_ids_sha256: idsHash },
      files: [{ path: "blackbird.db", bytes: database.length, sha256: databaseHash }],
    };
    const archive = zipArchive([
      { name: "blackbird.db", data: database },
      { name: "manifest.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") },
    ]);
    if (archive.length > MAX_ARCHIVE_BYTES) throw new Error("ARCHIVE_TOO_LARGE");
    writeFileSync(tempArchive, archive, { flag: "wx" });
    // The temporary file is created beside the destination, so rename is an
    // atomic publish on the same filesystem and works on Windows filesystems
    // where hard-link creation is unavailable or restricted.
    renameSync(tempArchive, target);
    return { status: "CREATED", archive_path: target, archive_id: manifest.archive_id, archive_bytes: archive.length, database_bytes: database.length, database_sha256: databaseHash, record_count: recordIds.length, schema_version: SCHEMA_VERSION };
  } finally {
    try { db?.close(); } catch { /* preserve primary outcome */ }
    try { if (existsSync(tempArchive)) rmSync(tempArchive, { force: true }); } catch { /* preserve primary outcome */ }
    try { readInput.cleanup?.(); } finally { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
}

export function verifyMemoryArchive(archivePath: string): Record<string, unknown> {
  try {
    const result = validatedArchive(archivePath);
    return { status: "VALID", archive_id: result.manifest.archive_id, created_at: result.manifest.created_at, archive_path: resolve(archivePath), database_bytes: result.database.length, record_count: result.manifest.source.record_count, schema_version: result.manifest.source.schema_version, database_sha256: result.manifest.files[0]!.sha256 };
  } catch (error) {
    const code = error instanceof Error ? error.message : "ARCHIVE_VERIFY_FAILED";
    return { status: "INVALID", archive_path: resolve(archivePath), error: code };
  }
}

export function listMemoryArchives(directory: string): Array<Record<string, unknown>> {
  const root = resolve(directory);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return [];
  return readdirSync(root).filter((name) => name.toLowerCase().endsWith(".zip")).sort().flatMap((name) => {
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) return [];
      const entries = unzipArchive(readFileSync(path));
      const manifest = JSON.parse(entries.get("manifest.json")?.toString("utf8") ?? "null") as Partial<ArchiveManifest> | null;
      return [{ name, bytes: stat.size, status: manifest?.format === MEMORY_ARCHIVE_FORMAT ? "UNVERIFIED" : "INVALID", archive_id: manifest?.archive_id ?? null, created_at: manifest?.created_at ?? null }];
    } catch { return [{ name, bytes: statSync(path).size, status: "INVALID", archive_id: null, created_at: null }]; }
  });
}

export function restoreMemoryArchive(archivePath: string, destinationDirectory: string): Record<string, unknown> {
  const destination = resolve(destinationDirectory);
  if (existsSync(destination)) throw new Error("ARCHIVE_RESTORE_TARGET_EXISTS");
  const { manifest, database } = validatedArchive(archivePath);
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const stagingDir = mkdtempSync(join(parent, `.${basename(destination)}.restore-`));
  const stagedDatabase = join(stagingDir, "blackbird.db");
  const target = join(destination, "blackbird.db");
  let destinationCreated = false;
  let databaseCreated = false;
  try {
    writeFileSync(stagedDatabase, database, { flag: "wx" });
    const staged = validateDatabaseFile(stagedDatabase);
    if (staged.idsHash !== manifest.source.record_ids_sha256) throw new Error("ARCHIVE_RESTORE_VERIFY_FAILED");
    mkdirSync(destination, { recursive: false });
    destinationCreated = true;
    const descriptor = openSync(target, "wx");
    databaseCreated = true;
    try { writeFileSync(descriptor, database); }
    finally { closeSync(descriptor); }
    const restored = validateDatabaseFile(target);
    if (restored.idsHash !== manifest.source.record_ids_sha256 || restored.recordIds.length !== manifest.source.record_count) throw new Error("ARCHIVE_RESTORE_VERIFY_FAILED");
    return { status: "RESTORED", archive_id: manifest.archive_id, database_path: target, record_count: restored.recordIds.length, schema_version: restored.schemaVersion };
  } catch (error) {
    if (databaseCreated) try { rmSync(target, { force: true }); } catch { /* preserve the primary failure */ }
    if (destinationCreated) try { rmdirSync(destination); } catch { /* never remove files created by another process */ }
    throw error;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function currentInventory(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT id,kind,project,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source FROM records ORDER BY id").all() as Array<Record<string, unknown>>;
  const metadata = db.prepare("SELECT record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id FROM record_meta ORDER BY record_id,rowid").all() as Array<Record<string, unknown>>;
  const provenance = db.prepare("SELECT record_id,source_type,source_ref,verified_at,evidence_strength FROM record_provenance ORDER BY record_id,source_type,source_ref,verified_at,rowid").all() as Array<Record<string, unknown>>;
  const links = db.prepare("SELECT from_id,to_id,relation,reason,created_at FROM record_links ORDER BY from_id,to_id,relation,created_at,rowid").all() as Array<Record<string, unknown>>;
  const byRecord = <T extends Record<string, unknown>>(items: readonly T[], key: string): Map<string, T[]> => {
    const grouped = new Map<string, T[]>();
    for (const item of items) {
      const value = item[key];
      if (typeof value !== "string") continue;
      const group = grouped.get(value) ?? [];
      group.push(item);
      grouped.set(value, group);
    }
    return grouped;
  };
  const metadataByRecord = byRecord(metadata, "record_id");
  const provenanceByRecord = byRecord(provenance, "record_id");
  const result = new Map<string, string>();
  for (const row of rows) {
    const id = String(row["id"]);
    const relatedLinks = links.filter((link) => link["from_id"] === id || link["to_id"] === id);
    result.set(id, sha256(canonicalJson({
      record: row,
      metadata: metadataByRecord.get(id) ?? [],
      provenance: provenanceByRecord.get(id) ?? [],
      links: relatedLinks,
    })));
  }
  return result;
}

export function compareMemoryArchive(dbPath: string, archivePath: string): Record<string, unknown> {
  const { manifest, database } = validatedArchive(archivePath);
  const tempDir = mkdtempSync(join(tmpdir(), "bbdb-archive-compare-"));
  const archivedPath = join(tempDir, "blackbird.db");
  const currentPath = resolve(dbPath);
  let input: ReturnType<typeof prepareReadOnlySnapshotInput> | null = null;
  let current: DatabaseSync | null = null;
  try {
    writeFileSync(archivedPath, database, { flag: "wx" });
    const archivedDb = new DatabaseSync(archivedPath, { readOnly: true });
    let archived: Map<string, string>;
    try { archived = currentInventory(archivedDb); } finally { archivedDb.close(); }
    input = prepareReadOnlySnapshotInput(currentPath);
    current = new DatabaseSync(readonlySqliteUrl(input), { readOnly: true });
    current.exec("PRAGMA query_only=ON");
    assertSchemaReady(current, currentPath);
    const live = currentInventory(current);
    const added = [...live.keys()].filter((id) => !archived.has(id)).sort();
    const removed = [...archived.keys()].filter((id) => !live.has(id)).sort();
    const changed = [...live.keys()].filter((id) => archived.has(id) && live.get(id) !== archived.get(id)).sort();
    return { archive_id: manifest.archive_id, current_record_count: live.size, archived_record_count: archived.size, added, removed, changed, identical: added.length === 0 && removed.length === 0 && changed.length === 0 };
  } finally {
    try { current?.close(); } catch { /* preserve report */ }
    try { input?.cleanup?.(); } finally { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
}
