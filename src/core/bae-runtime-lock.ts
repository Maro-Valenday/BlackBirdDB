import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join, resolve } from "node:path";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";

export interface BaeRuntimeLockOwner {
  pid: number;
  token: string;
  started_at: string;
}

export interface BaeRuntimeLockStatus {
  locked: boolean;
  owner?: BaeRuntimeLockOwner;
  state: "LOCKED" | "UNLOCKED" | "UNKNOWN";
}

export interface BaeRuntimeStopRequest {
  requested: boolean;
  owner?: BaeRuntimeLockOwner;
  reason?: "NOT_RUNNING" | "OWNER_METADATA_UNAVAILABLE" | "LOCK_STATE_UNKNOWN";
}

export class BaeRuntimeLockError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BaeRuntimeLockError";
    this.code = code;
  }
}

function pathsFor(stateDbPath: string): { lockPath: string; ownerPath: string } {
  const statePath = resolve(stateDbPath);
  const prefix = basename(statePath).replace(/[^A-Za-z0-9._-]/gu, "_");
  const directory = dirname(statePath);
  return {
    lockPath: join(directory, `${prefix}.runtime-lock.sqlite`),
    ownerPath: join(directory, `${prefix}.runtime-owner.json`),
  };
}

function stopMarkerPath(lockPath: string, token: string): string {
  return `${lockPath}.stop-${token}`;
}

function readOwner(ownerPath: string): BaeRuntimeLockOwner | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(ownerPath, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const owner = value as Record<string, unknown>;
    if (!Number.isInteger(owner.pid) || Number(owner.pid) < 1 || typeof owner.token !== "string" || !/^[a-f0-9-]{36}$/u.test(owner.token) || typeof owner.started_at !== "string") return undefined;
    return { pid: Number(owner.pid), token: owner.token, started_at: owner.started_at };
  } catch {
    return undefined;
  }
}

function isBusyError(error: unknown): boolean {
  return error instanceof Error && /database is locked|database is busy/u.test(error.message);
}

export class BaeRuntimeLock {
  readonly owner: BaeRuntimeLockOwner;
  readonly lockPath: string;
  readonly ownerPath: string;
  private readonly stateDbPath: string;
  private readonly db: DatabaseSync;
  private released = false;

  private constructor(db: DatabaseSync, stateDbPath: string, paths: { lockPath: string; ownerPath: string }, owner: BaeRuntimeLockOwner) {
    this.db = db;
    this.stateDbPath = resolve(stateDbPath);
    this.lockPath = paths.lockPath;
    this.ownerPath = paths.ownerPath;
    this.owner = owner;
  }

  static pathsFor(stateDbPath: string): { lockPath: string; ownerPath: string } {
    return pathsFor(stateDbPath);
  }

  static acquire(stateDbPath: string): BaeRuntimeLock {
    const paths = pathsFor(stateDbPath);
    guardDiagnosticPath({ env: process.env, path: paths.lockPath });
    mkdirSync(dirname(paths.lockPath), { recursive: true });
    const db = new DatabaseSync(paths.lockPath);
    const owner: BaeRuntimeLockOwner = { pid: process.pid, token: randomUUID(), started_at: new Date().toISOString() };
    let temporaryOwnerPath: string | undefined;
    try {
      db.exec("PRAGMA busy_timeout = 0; CREATE TABLE IF NOT EXISTS runtime_owner (id INTEGER PRIMARY KEY CHECK(id = 1), token TEXT NOT NULL, pid INTEGER NOT NULL, started_at TEXT NOT NULL);");
      db.exec("BEGIN EXCLUSIVE;");
      db.prepare("INSERT OR REPLACE INTO runtime_owner(id, token, pid, started_at) VALUES(1, ?, ?, ?)").run(owner.token, owner.pid, owner.started_at);

      temporaryOwnerPath = `${paths.ownerPath}.${owner.token}.tmp`;
      writeFileSync(temporaryOwnerPath, JSON.stringify(owner), { encoding: "utf8", flag: "wx" });
      renameSync(temporaryOwnerPath, paths.ownerPath);
      return new BaeRuntimeLock(db, stateDbPath, paths, owner);
    } catch (error) {
      if (temporaryOwnerPath !== undefined) rmSync(temporaryOwnerPath, { force: true });
      try { db.exec("ROLLBACK;"); } catch { /* no transaction was acquired */ }
      db.close();
      if (isBusyError(error)) throw new BaeRuntimeLockError("BAE_RUNTIME_ALREADY_RUNNING", "BAE runtime lock is already held");
      throw new BaeRuntimeLockError("BAE_RUNTIME_LOCK_FAILED", "BAE runtime lock could not be acquired");
    }
  }

  static status(stateDbPath: string): BaeRuntimeLockStatus {
    const paths = pathsFor(stateDbPath);
    guardDiagnosticPath({ env: process.env, path: paths.lockPath, readonly: true });
    const owner = readOwner(paths.ownerPath);
    if (!existsSync(paths.lockPath)) return { locked: false, ...(owner === undefined ? {} : { owner }), state: "UNLOCKED" };
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(paths.lockPath);
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
      db.exec("ROLLBACK;");
      db.close();
      return { locked: false, ...(owner === undefined ? {} : { owner }), state: "UNLOCKED" };
    } catch (error) {
      try { db?.close(); } catch { /* close may itself observe the active transaction */ }
      if (isBusyError(error)) return { locked: true, ...(owner === undefined ? {} : { owner }), state: "LOCKED" };
      return { locked: true, ...(owner === undefined ? {} : { owner }), state: "UNKNOWN" };
    }
  }

  static requestStop(stateDbPath: string): BaeRuntimeStopRequest {
    const status = BaeRuntimeLock.status(stateDbPath);
    if (status.state === "UNKNOWN") return { requested: false, ...(status.owner === undefined ? {} : { owner: status.owner }), reason: "LOCK_STATE_UNKNOWN" };
    if (!status.locked) return { requested: false, ...(status.owner === undefined ? {} : { owner: status.owner }), reason: "NOT_RUNNING" };
    if (status.owner === undefined) return { requested: false, reason: "OWNER_METADATA_UNAVAILABLE" };
    const marker = stopMarkerPath(pathsFor(stateDbPath).lockPath, status.owner.token);
    try { writeFileSync(marker, "stop\n", { encoding: "utf8", flag: "wx" }); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) return { requested: false, owner: status.owner, reason: "OWNER_METADATA_UNAVAILABLE" };
    }
    return { requested: true, owner: status.owner };
  }

  /**
   * Confirm that this handle still owns the live SQLite lock. The owner file
   * alone is not sufficient because a process can lose its SQLite connection
   * while its metadata remains on disk.
   */
  isHeld(): boolean {
    if (this.released) return false;
    try {
      this.db.prepare("SELECT 1").get();
      const owner = readOwner(this.ownerPath);
      if (owner?.token !== this.owner.token) return false;
      const status = BaeRuntimeLock.status(this.stateDbPath);
      return status.locked && status.owner?.token === this.owner.token;
    } catch {
      return false;
    }
  }

  stopRequested(): boolean {
    return existsSync(stopMarkerPath(this.lockPath, this.owner.token));
  }

  release(): void {
    if (this.released) return;
    try {
      const current = readOwner(this.ownerPath);
      if (current?.token === this.owner.token) {
        rmSync(this.ownerPath, { force: true });
        rmSync(stopMarkerPath(this.lockPath, this.owner.token), { force: true });
      }
    } finally {
      try { this.db.exec("ROLLBACK;"); } catch { /* the transaction may have been rolled back already */ }
      this.db.close();
      this.released = true;
    }
  }
}
