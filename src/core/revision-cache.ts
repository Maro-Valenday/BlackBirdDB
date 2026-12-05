import { createHash } from "node:crypto";

import { canonicalJson } from "./text.ts";

export type DeliveryLayer = "stable" | "dynamic";

export interface RevisionCacheKey {
  project: string;
  root: string;
  session: string;
  scope: string;
  memoryRevision: string;
  codeRevision: string;
  lifecyclePolicy: string;
  modelContextBudget: number;
  focus: string;
  layer: DeliveryLayer;
}

export interface RevisionCacheEntry<T> {
  key: RevisionCacheKey;
  keyHash: string;
  value: T;
  createdAt: number;
  expiresAt: number;
}

export interface RevisionCacheStats {
  hits: number;
  misses: number;
  refreshes: number;
  invalidations: number;
  expirations: number;
  corruptions: number;
  evictions: number;
}

export interface RevisionCacheSnapshot {
  version: 1;
  entries: Array<{ key: RevisionCacheKey; keyHash: string; value: unknown; createdAt: number; expiresAt: number }>;
}

export interface RevisionStageCacheStats {
  hits: number;
  misses: number;
  writes: number;
  invalidations: number;
  evictions: number;
}

/**
 * Bounded in-process memoization for deterministic pipeline stages.
 *
 * This is deliberately kept beside RevisionCache and is owned by the delivery
 * coordinator. It stores computation results only; authoritative memory,
 * dependency revisions, and durable delivery records remain in SQLite. Callers
 * must include every source revision and configuration input in the key. An
 * unavailable revision must therefore bypass this memo rather than guessing.
 */
export class RevisionStageCache {
  private readonly entries = new Map<string, { value: unknown; createdAt: number }>();
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly statsValue: RevisionStageCacheStats = { hits: 0, misses: 0, writes: 0, invalidations: 0, evictions: 0 };

  constructor(maxEntries = 512, now: () => number = Date.now) {
    if (!Number.isFinite(maxEntries) || maxEntries < 1) throw new TypeError("DELIVERY_STAGE_CACHE_SIZE_INVALID");
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    this.now = now;
  }

  get<T>(key: string): T | null {
    if (typeof key !== "string" || key.trim() === "") {
      this.statsValue.misses += 1;
      return null;
    }
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.statsValue.misses += 1;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.statsValue.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T): void {
    if (typeof key !== "string" || key.trim() === "") return;
    if (this.entries.has(key)) this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.statsValue.evictions += 1;
    }
    this.entries.set(key, { value, createdAt: this.now() });
    this.statsValue.writes += 1;
  }

  invalidate(predicate?: (key: string) => boolean): number {
    const keys = [...this.entries.keys()].filter((key) => predicate === undefined || predicate(key));
    for (const key of keys) this.entries.delete(key);
    this.statsValue.invalidations += keys.length;
    return keys.length;
  }

  clear(): number { return this.invalidate(); }

  stats(): RevisionStageCacheStats { return { ...this.statsValue }; }
}

function normalized(value: string, max = 512): string {
  return Array.from(value.trim().replace(/\s+/gu, " ")).slice(0, max).join("");
}

function normalizedFocus(value: string): string {
  const canonical = value.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
  const chars = Array.from(canonical);
  if (chars.length <= 2_000) return chars.join("");
  // Keep the persisted key bounded while retaining a collision-resistant
  // fingerprint for prompt content beyond the preview boundary.
  const digest = createHash("sha256").update(canonical).digest("hex");
  return `${chars.slice(0, 1_928).join("")}|sha256:${digest}`;
}

export function normalizeRevisionCacheKey(input: RevisionCacheKey): RevisionCacheKey {
  if (!Number.isFinite(input.modelContextBudget) || input.modelContextBudget < 1) throw new TypeError("DELIVERY_BUDGET_INVALID");
  return {
    project: normalized(input.project, 200),
    root: normalized(input.root, 2_000),
    session: normalized(input.session, 200),
    scope: normalized(input.scope, 120),
    memoryRevision: normalized(input.memoryRevision, 200),
    codeRevision: normalized(input.codeRevision, 200),
    lifecyclePolicy: normalized(input.lifecyclePolicy, 200),
    modelContextBudget: Math.floor(input.modelContextBudget),
    focus: normalizedFocus(input.focus),
    layer: input.layer,
  };
}

export function revisionCacheKeyHash(key: RevisionCacheKey): string {
  return createHash("sha256").update(canonicalJson(normalizeRevisionCacheKey(key))).digest("hex");
}

function sameIdentity(a: RevisionCacheKey, b: RevisionCacheKey): boolean {
  return a.project === b.project && a.root === b.root && a.session === b.session
    && a.scope === b.scope && a.lifecyclePolicy === b.lifecyclePolicy
    && a.modelContextBudget === b.modelContextBudget && a.focus === b.focus && a.layer === b.layer;
}

export class RevisionCache<T> {
  private readonly entries = new Map<string, RevisionCacheEntry<T>>();
  private readonly statsValue: RevisionCacheStats = { hits: 0, misses: 0, refreshes: 0, invalidations: 0, expirations: 0, corruptions: 0, evictions: 0 };
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxEntries: number;

  constructor(ttlMs = 5 * 60_000, now: () => number = Date.now, maxEntries = 256) {
    this.ttlMs = ttlMs;
    this.now = now;
    if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new TypeError("DELIVERY_TTL_INVALID");
    if (!Number.isFinite(maxEntries) || maxEntries < 1) throw new TypeError("DELIVERY_CACHE_SIZE_INVALID");
    this.maxEntries = Math.floor(maxEntries);
  }

  get(keyInput: RevisionCacheKey): RevisionCacheEntry<T> | null {
    const key = normalizeRevisionCacheKey(keyInput);
    const hash = revisionCacheKeyHash(key);
    const entry = this.entries.get(hash);
    if (entry === undefined || entry.keyHash !== hash) { this.statsValue.misses += 1; return null; }
    if (entry.expiresAt < this.now()) {
      this.entries.delete(hash);
      this.statsValue.expirations += 1;
      this.statsValue.misses += 1;
      return null;
    }
    this.statsValue.hits += 1;
    return entry;
  }

  latestStale(keyInput: RevisionCacheKey): RevisionCacheEntry<T> | null {
    const key = normalizeRevisionCacheKey(keyInput);
    const now = this.now();
    const candidates = [...this.entries.values()].filter((entry) => sameIdentity(entry.key, key) && entry.expiresAt >= now);
    candidates.sort((a, b) => b.createdAt - a.createdAt);
    return candidates[0] ?? null;
  }

  replace(keyInput: RevisionCacheKey, value: T, now = this.now()): RevisionCacheEntry<T> {
    const key = normalizeRevisionCacheKey(keyInput);
    const keyHash = revisionCacheKeyHash(key);
    const previous = this.entries.get(keyHash);
    const entry: RevisionCacheEntry<T> = { key, keyHash, value, createdAt: now, expiresAt: now + this.ttlMs };
    // Map insertion order is the deterministic eviction order. Reinsert a
    // refreshed key so a hot entry is not evicted as the oldest item.
    if (previous !== undefined) this.entries.delete(keyHash);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.statsValue.evictions += 1;
    }
    this.entries.set(keyHash, entry);
    if (previous !== undefined) this.statsValue.refreshes += 1;
    return entry;
  }

  invalidate(predicate?: (entry: RevisionCacheEntry<T>) => boolean): number {
    const matches = [...this.entries.entries()].filter(([, entry]) => predicate === undefined || predicate(entry));
    for (const [hash] of matches) this.entries.delete(hash);
    this.statsValue.invalidations += matches.length;
    return matches.length;
  }

  invalidateIdentity(identity: Pick<RevisionCacheKey, "project" | "root" | "session">): number {
    return this.invalidate((entry) => entry.key.project === identity.project && entry.key.root === identity.root && entry.key.session === identity.session);
  }

  stats(): RevisionCacheStats { return { ...this.statsValue }; }

  exportSnapshot(): RevisionCacheSnapshot {
    return { version: 1, entries: [...this.entries.values()].map((entry) => ({ ...entry, value: entry.value })) };
  }

  importSnapshot(raw: string): boolean {
    try {
      const parsed = JSON.parse(raw) as RevisionCacheSnapshot;
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error("invalid snapshot");
      const next = new Map<string, RevisionCacheEntry<T>>();
      for (const row of parsed.entries) {
        const key = normalizeRevisionCacheKey(row.key);
        const keyHash = revisionCacheKeyHash(key);
        if (keyHash !== row.keyHash || !Number.isFinite(row.createdAt) || !Number.isFinite(row.expiresAt)
          || row.expiresAt < row.createdAt || (key.layer !== "stable" && key.layer !== "dynamic")) throw new Error("invalid entry");
        next.set(keyHash, { key, keyHash, value: row.value as T, createdAt: row.createdAt, expiresAt: row.expiresAt });
      }
      if (next.size > this.maxEntries) {
        const bounded = [...next.values()].sort((a, b) => b.createdAt - a.createdAt || a.keyHash.localeCompare(b.keyHash)).slice(0, this.maxEntries);
        next.clear();
        for (const entry of bounded) next.set(entry.keyHash, entry);
        this.statsValue.evictions += parsed.entries.length - bounded.length;
      }
      this.entries.clear();
      for (const [hash, entry] of next) this.entries.set(hash, entry);
      return true;
    } catch {
      this.entries.clear();
      this.statsValue.corruptions += 1;
      return false;
    }
  }
}
