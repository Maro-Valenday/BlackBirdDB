import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { RevisionCache, RevisionStageCache, revisionCacheKeyHash, type DeliveryLayer, type RevisionCacheEntry, type RevisionCacheKey, type RevisionCacheStats } from "./revision-cache.ts";

export interface TrustedDeliveryIdentity {
  project: string;
  root: string;
  session: string;
}

export interface DeliveryRequest<T> {
  identity: TrustedDeliveryIdentity;
  scope: string;
  memoryRevision: string;
  codeRevision: string;
  lifecyclePolicy: string;
  modelContextBudget: number;
  focus: string;
  layer: DeliveryLayer;
  build: () => T | Promise<T>;
  /**
   * Re-checks authoritative inputs immediately before cache reuse and before
   * publishing a newly built value. A false result fails closed so an older
   * context can never be published after its inputs changed.
   */
  validate?: () => boolean | Promise<boolean>;
  allowStale?: (entry: RevisionCacheEntry<T>) => boolean;
  suppressDuplicate?: boolean;
}

export type DeliveryStatus = "disabled" | "hit" | "miss" | "refresh" | "stale-if-error" | "duplicate" | "error";

export interface DeliveryResult<T> {
  status: DeliveryStatus;
  value: T | null;
  key: RevisionCacheKey;
  keyHash: string;
  error?: unknown;
}

export interface DeliveryCoordinatorOptions {
  enabled?: boolean;
  ttlMs?: number;
  now?: () => number;
}

function trustedRoot(root: string): string {
  const absolute = resolve(root);
  try { return realpathSync.native(absolute); } catch { throw new TypeError("DELIVERY_ROOT_INVALID"); }
}

function keyFor(request: DeliveryRequest<unknown>): RevisionCacheKey {
  const project = request.identity.project.trim();
  const session = request.identity.session.trim();
  if (project === "" || session === "") throw new TypeError("DELIVERY_IDENTITY_INVALID");
  return {
    project,
    root: trustedRoot(request.identity.root),
    session,
    scope: request.scope,
    memoryRevision: request.memoryRevision,
    codeRevision: request.codeRevision,
    lifecyclePolicy: request.lifecyclePolicy,
    modelContextBudget: request.modelContextBudget,
    focus: request.focus,
    layer: request.layer,
  };
}

export class DeliveryCoordinator<T> {
  readonly cache: RevisionCache<T>;
  /** Stage memoization belongs to this coordinator and is never authoritative. */
  readonly stageCache = new RevisionStageCache();
  private readonly enabled: boolean;
  private readonly delivered = new Map<string, TrustedDeliveryIdentity>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(options: DeliveryCoordinatorOptions = {}) {
    this.enabled = options.enabled === true;
    this.cache = new RevisionCache<T>(options.ttlMs, options.now);
  }

  isEnabled(): boolean { return this.enabled; }

  async deliver(request: DeliveryRequest<T>): Promise<DeliveryResult<T>> {
    const key = keyFor(request as DeliveryRequest<unknown>);
    const keyHash = this.cacheKeyHash(key);
    if (!this.enabled) return { status: "disabled", value: null, key, keyHash };
    let validationFailed = false;
    const cached = this.cache.get(key);
    if (cached !== null) {
      let valid = true;
      if (request.validate !== undefined) {
        try { valid = await request.validate(); } catch { valid = false; }
      }
      if (request.validate !== undefined && !valid) {
        validationFailed = true;
        // Treat an apparently current entry as a miss when its authoritative
        // inputs changed between key construction and lookup.
      } else {
      if (request.suppressDuplicate !== false && this.delivered.has(keyHash)) return { status: "duplicate", value: null, key, keyHash };
      this.delivered.set(keyHash, { ...request.identity, root: key.root });
      return { status: "hit", value: cached.value, key, keyHash };
      }
    }
    // Keep refresh/miss status semantics for revision changes. The in-memory
    // scan is bounded by the coordinator cache; persistent stale lookup is
    // intentionally kept out of the hook unless a caller explicitly opts in.
    const stale = this.cache.latestStale(key);
    const existing = this.inFlight.get(keyHash);
    if (existing !== undefined) {
      try {
        const value = await existing;
        if (request.validate !== undefined) {
          let valid = true;
          try { valid = await request.validate(); } catch { valid = false; }
          if (!valid) {
            validationFailed = true;
            throw new Error("DELIVERY_INPUT_STALE");
          }
        }
        if (request.suppressDuplicate !== false && this.delivered.has(keyHash)) return { status: "duplicate", value: null, key, keyHash };
        this.delivered.set(keyHash, { ...request.identity, root: key.root });
        return { status: "hit", value, key, keyHash };
      } catch (error) {
        if (!validationFailed && !(error instanceof Error && error.message === "DELIVERY_INPUT_STALE")
          && stale !== null && request.allowStale?.(stale) === true) {
          this.delivered.set(keyHash, { ...request.identity, root: key.root });
          return { status: "stale-if-error", value: stale.value, key, keyHash, error };
        }
        return { status: "error", value: null, key, keyHash, error };
      }
    }
    const build = Promise.resolve().then(async () => {
      const value = await request.build();
      if (request.validate !== undefined) {
        let valid = true;
        try { valid = await request.validate(); } catch { valid = false; }
        if (!valid) { validationFailed = true; throw new Error("DELIVERY_INPUT_STALE"); }
      }
      this.cache.replace(key, value);
      return value;
    });
    this.inFlight.set(keyHash, build);
    try {
      const value = await build;
      this.delivered.set(keyHash, { ...request.identity, root: key.root });
      return { status: stale === null ? "miss" : "refresh", value, key, keyHash };
    } catch (error) {
      if (!validationFailed && !(error instanceof Error && error.message === "DELIVERY_INPUT_STALE")
        && stale !== null && request.allowStale?.(stale) === true) {
        this.delivered.set(keyHash, { ...request.identity, root: key.root });
        return { status: "stale-if-error", value: stale.value, key, keyHash, error };
      }
      return { status: "error", value: null, key, keyHash, error };
    } finally {
      if (this.inFlight.get(keyHash) === build) this.inFlight.delete(keyHash);
    }
  }

  deliverSync(request: DeliveryRequest<T>): DeliveryResult<T> {
    const key = keyFor(request as DeliveryRequest<unknown>);
    const keyHash = this.cacheKeyHash(key);
    if (!this.enabled) return { status: "disabled", value: null, key, keyHash };
    let validationFailed = false;
    const cached = this.cache.get(key);
    if (cached !== null) {
      let valid = true;
      if (request.validate !== undefined) {
        try { valid = request.validate(); } catch { valid = false; }
      }
      if (request.validate !== undefined && !valid) {
        validationFailed = true;
        // Fall through to a synchronous rebuild. The old entry remains
        // available only as a stale candidate and is never returned here.
      } else {
      if (request.suppressDuplicate !== false && this.delivered.has(keyHash)) return { status: "duplicate", value: null, key, keyHash };
      this.delivered.set(keyHash, { ...request.identity, root: key.root });
      return { status: "hit", value: cached.value, key, keyHash };
      }
    }
    const stale = this.cache.latestStale(key);
    try {
      const value = request.build();
      if (value !== null && typeof value === "object" && typeof (value as PromiseLike<unknown>).then === "function") throw new TypeError("DELIVERY_SYNC_BUILDER_ASYNC");
      if (request.validate !== undefined) {
        let valid = true;
        try { valid = request.validate(); } catch { valid = false; }
        if (!valid) { validationFailed = true; throw new Error("DELIVERY_INPUT_STALE"); }
      }
      this.cache.replace(key, value);
      this.delivered.set(keyHash, { ...request.identity, root: key.root });
      return { status: stale === null ? "miss" : "refresh", value, key, keyHash };
    } catch (error) {
      if (!validationFailed && !(error instanceof Error && error.message === "DELIVERY_INPUT_STALE")
        && stale !== null && request.allowStale?.(stale) === true) {
        this.delivered.set(keyHash, { ...request.identity, root: key.root });
        return { status: "stale-if-error", value: stale.value, key, keyHash, error };
      }
      return { status: "error", value: null, key, keyHash, error };
    }
  }

  invalidateIdentity(identity: TrustedDeliveryIdentity): number {
    const root = trustedRoot(identity.root);
    const removed = this.cache.invalidateIdentity({ project: identity.project.trim(), root, session: identity.session.trim() });
    for (const [hash, delivered] of this.delivered) {
      // `delivered.root` is stored after canonicalization. Comparing it
      // directly keeps lifecycle cleanup fail-open if the repository was
      // removed after the entry was created.
      if (delivered.project.trim() === identity.project.trim() && delivered.root === root && delivered.session.trim() === identity.session.trim()) this.delivered.delete(hash);
    }
    // A lifecycle clear/fork invalidates all stage keys for this coordinator's
    // root. Revision-keyed entries remain safe, but clearing bounds recovery
    // memory and prevents a prior session's intermediate results being reused.
    this.stageCache.clear();
    return removed;
  }

  invalidateAll(): number { this.delivered.clear(); this.stageCache.clear(); return this.cache.invalidate(); }

  stats(): RevisionCacheStats { return this.cache.stats(); }

  private cacheKeyHash(key: RevisionCacheKey): string {
    return revisionCacheKeyHash(key);
  }
}
