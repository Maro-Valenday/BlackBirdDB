import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, fsyncSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

import {
  normalizeRevisionCacheKey,
  revisionCacheKeyHash,
  type RevisionCacheEntry,
  type RevisionCacheKey,
} from "./revision-cache.ts";

const VERSION = 1;
const MAX_VALUE_CHARS = 16_000;

export interface PersistentDeliveryCacheOptions {
  cacheDir: string;
  ttlMs?: number;
  now?: () => number;
  maxValueChars?: number;
  maxEntries?: number;
}

export interface PersistentDeliveryCacheStats {
  hits: number;
  misses: number;
  staleHits: number;
  writes: number;
  invalidations: number;
  expirations: number;
  corruptions: number;
  failures: number;
  evictions: number;
}

interface CacheEnvelope {
  version: 1;
  key: RevisionCacheKey;
  keyHash: string;
  value: string;
  createdAt: number;
  expiresAt: number;
}

function sameIdentity(a: RevisionCacheKey, b: RevisionCacheKey): boolean {
  return a.project === b.project && a.root === b.root && a.session === b.session
    && a.scope === b.scope && a.lifecyclePolicy === b.lifecyclePolicy
    && a.modelContextBudget === b.modelContextBudget && a.focus === b.focus && a.layer === b.layer;
}

function boundedValue(value: string, max: number): string {
  return Array.from(value).slice(0, max).join("");
}

function hasSymlinkComponent(path: string): boolean {
  let current = resolve(path);
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      // Missing ancestors are created by ensureDir; other filesystem errors
      // fail closed rather than allowing a path with unknown ownership.
      if (!(error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT")) return true;
    }
    const parent = resolve(current, "..");
    if (parent === current) return false;
    current = parent;
  }
}

function isEnvelope(value: unknown): value is CacheEnvelope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.version === VERSION && typeof row.keyHash === "string" && typeof row.value === "string"
    && Number.isFinite(row.createdAt) && Number.isFinite(row.expiresAt) && row.key !== null && typeof row.key === "object";
}

export class PersistentDeliveryCache {
  private readonly cacheDir: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxValueChars: number;
  private readonly maxEntries: number;
  private readonly statsValue: PersistentDeliveryCacheStats = { hits: 0, misses: 0, staleHits: 0, writes: 0, invalidations: 0, expirations: 0, corruptions: 0, failures: 0, evictions: 0 };

  constructor(options: PersistentDeliveryCacheOptions) {
    if (typeof options.cacheDir !== "string" || !isAbsolute(options.cacheDir)) throw new TypeError("DELIVERY_CACHE_DIR_INVALID");
    if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs < 0)) throw new TypeError("DELIVERY_TTL_INVALID");
    this.cacheDir = resolve(options.cacheDir);
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
    this.maxValueChars = Math.max(1, Math.min(MAX_VALUE_CHARS, Math.trunc(options.maxValueChars ?? MAX_VALUE_CHARS)));
    if (options.maxEntries !== undefined && (!Number.isFinite(options.maxEntries) || options.maxEntries < 1)) throw new TypeError("DELIVERY_CACHE_SIZE_INVALID");
    this.maxEntries = Math.max(1, Math.min(4_096, Math.trunc(options.maxEntries ?? 256)));
  }

  private filePath(key: RevisionCacheKey): string {
    return join(this.cacheDir, `${revisionCacheKeyHash(key)}.json`);
  }

  private ensureDir(): boolean {
    try {
      if (hasSymlinkComponent(this.cacheDir)) return false;
      if (existsSync(this.cacheDir)) {
        const stat = lstatSync(this.cacheDir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      } else mkdirSync(this.cacheDir, { recursive: true });
      if (hasSymlinkComponent(this.cacheDir)) return false;
      return true;
    } catch {
      this.statsValue.failures += 1;
      return false;
    }
  }

  private readEnvelope(path: string): CacheEnvelope | null {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        this.statsValue.corruptions += 1;
        return null;
      }
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (!isEnvelope(parsed)) throw new Error("invalid envelope");
      const key = normalizeRevisionCacheKey(parsed.key);
      if (revisionCacheKeyHash(key) !== parsed.keyHash || parsed.value.length > this.maxValueChars || parsed.expiresAt < parsed.createdAt) throw new Error("invalid envelope");
      return { version: VERSION, key, keyHash: parsed.keyHash, value: parsed.value, createdAt: parsed.createdAt, expiresAt: parsed.expiresAt };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT")) {
        this.statsValue.corruptions += 1;
      }
      return null;
    }
  }

  get(keyInput: RevisionCacheKey): RevisionCacheEntry<string> | null {
    const key = normalizeRevisionCacheKey(keyInput);
    const envelope = this.readEnvelope(this.filePath(key));
    if (envelope === null || envelope.keyHash !== revisionCacheKeyHash(key)) { this.statsValue.misses += 1; return null; }
    if (envelope.expiresAt < this.now()) {
      this.statsValue.expirations += 1;
      try { unlinkSync(this.filePath(key)); } catch { /* fail-open */ }
      this.statsValue.misses += 1;
      return null;
    }
    this.statsValue.hits += 1;
    return envelope;
  }

  latestStale(keyInput: RevisionCacheKey): RevisionCacheEntry<string> | null {
    const key = normalizeRevisionCacheKey(keyInput);
    let names: string[];
    try { names = readdirSync(this.cacheDir).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)); } catch { return null; }
    const now = this.now();
    const candidates: CacheEnvelope[] = [];
    for (const name of names) {
      const envelope = this.readEnvelope(join(this.cacheDir, name));
      if (envelope !== null && envelope.expiresAt >= now && sameIdentity(envelope.key, key)) candidates.push(envelope);
    }
    candidates.sort((a, b) => b.createdAt - a.createdAt);
    const result = candidates[0] ?? null;
    if (result !== null) this.statsValue.staleHits += 1;
    return result;
  }

  put(keyInput: RevisionCacheKey, value: string, now = this.now()): boolean {
    const key = normalizeRevisionCacheKey(keyInput);
    if (typeof value !== "string") return false;
    const bounded = boundedValue(value, this.maxValueChars);
    if (!this.ensureDir()) return false;
    const keyHash = revisionCacheKeyHash(key);
    const target = this.filePath(key);
    try {
      if (lstatSync(target).isSymbolicLink()) return false;
    } catch {
      // Target is absent, which is the normal atomic-create path.
    }
    this.sweep(now, keyHash);
    const envelope: CacheEnvelope = { version: VERSION, key, keyHash, value: bounded, createdAt: now, expiresAt: now + this.ttlMs };
    const temporary = join(this.cacheDir, `.${envelope.keyHash}.${randomUUID()}.tmp`);
    try {
      try {
        if (lstatSync(target).isSymbolicLink()) return false;
      } catch {
        // Target is absent, which is the normal atomic-create path.
      }
      const fd = openSync(temporary, "wx");
      try { writeFileSync(fd, JSON.stringify(envelope), "utf8"); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, target);
      this.statsValue.writes += 1;
      return true;
    } catch {
      this.statsValue.failures += 1;
      try { unlinkSync(temporary); } catch { /* fail-open */ }
      return false;
    }
  }

  /** Remove expired/corrupt entries and enforce the bounded file count. */
  private sweep(now: number, retainHash: string): void {
    let names: string[];
    try { names = readdirSync(this.cacheDir).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)); } catch { return; }
    const valid: Array<{ name: string; createdAt: number }> = [];
    for (const name of names) {
      const path = join(this.cacheDir, name);
      const envelope = this.readEnvelope(path);
      if (envelope === null) {
        try { unlinkSync(path); } catch { /* fail-open */ }
        continue;
      }
      if (envelope.expiresAt < now && name !== `${retainHash}.json`) {
        try { unlinkSync(path); this.statsValue.expirations += 1; } catch { this.statsValue.failures += 1; }
        continue;
      }
      valid.push({ name, createdAt: envelope.createdAt });
    }
    const excess = Math.max(0, valid.length - this.maxEntries + (valid.some((item) => item.name === `${retainHash}.json`) ? 0 : 1));
    if (excess === 0) return;
    valid.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
    let removed = 0;
    for (const item of valid) {
      if (removed >= excess || item.name === `${retainHash}.json`) continue;
      try { unlinkSync(join(this.cacheDir, item.name)); removed += 1; this.statsValue.evictions += 1; } catch { this.statsValue.failures += 1; }
    }
  }

  invalidateIdentity(identity: Pick<RevisionCacheKey, "project" | "root" | "session">): number {
    let names: string[];
    try { names = readdirSync(this.cacheDir).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
      const path = join(this.cacheDir, name);
      const envelope = this.readEnvelope(path);
      if (envelope === null || envelope.key.project !== identity.project || envelope.key.root !== identity.root || envelope.key.session !== identity.session) continue;
      try { unlinkSync(path); removed += 1; } catch { this.statsValue.failures += 1; }
    }
    this.statsValue.invalidations += removed;
    return removed;
  }

  invalidateAll(): number {
    let names: string[];
    try { names = readdirSync(this.cacheDir).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)); } catch { return 0; }
    let removed = 0;
    for (const name of names) { try { unlinkSync(join(this.cacheDir, name)); removed += 1; } catch { this.statsValue.failures += 1; } }
    this.statsValue.invalidations += removed;
    return removed;
  }

  stats(): PersistentDeliveryCacheStats { return { ...this.statsValue }; }
}
