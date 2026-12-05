import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { baeMemoryOutboxSchemaReady, drainMemoryOutbox, type BaeMemoryOutboxStats } from "../core/bae-memory-outbox.ts";
import { isoTimestamp } from "../core/text.ts";
import { memoryAcquisitionSchemaReady } from "../memory-brain/acquisition-event.ts";
import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import { GLOBAL_PROJECT } from "../core/records.ts";
import type { ResourceGuard } from "../core/resource-guard.ts";

export type MemoryAcquisitionWorkerState = "CREATED" | "RUNNING" | "STOPPED";

export interface MemoryAcquisitionWorkerOptions {
  readonly db: DatabaseSync;
  readonly identity: MemoryIdentity;
  /** The path is metadata supplied by the host; the worker never resolves or migrates it. */
  readonly databasePath?: string;
  readonly intervalMs?: number;
  readonly limit?: number;
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
  /** Host-level privilege for the single global worker to drain all trusted scopes. */
  readonly allowScopeRecovery?: boolean;
  /** Optional admission controller for BBDB-owned background work. */
  readonly resourceGuard?: ResourceGuard;
  readonly logger?: (event: MemoryAcquisitionWorkerLog) => void;
}

export interface MemoryAcquisitionWorkerLog {
  readonly event: "started" | "stopped" | "cycle_succeeded" | "cycle_failed" | "cycle_deferred";
  readonly worker_id: string;
  readonly cycle_id?: string;
  readonly correlation_id?: string;
  readonly database_path?: string;
  readonly delivered?: number;
  readonly retried?: number;
  readonly quarantined?: number;
  readonly error?: string;
}

export interface MemoryAcquisitionWorkerCycle {
  readonly status: "SUCCEEDED" | "FAILED" | "DEFERRED";
  readonly workerId: string;
  readonly cycleId: string;
  readonly correlationId: string;
  readonly databasePath: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly delivered: number;
  readonly retried: number;
  readonly quarantined: number;
  readonly error: string | null;
}

const truthyNumber = (value: number | undefined, fallback: number, minimum: number, maximum: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
};

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 300) || "MEMORY_ACQUISITION_WORKER_FAILED";
}

/**
 * Host-neutral lifecycle for the existing durable outbox consumer.
 *
 * This class deliberately does not create tables, migrate databases, prune
 * history, or implement a second acquisition algorithm. Hosts provision and
 * open the approved database, then supply its handle and identity here.
 */
export class MemoryAcquisitionWorker {
  readonly workerId: string = `memory-worker-${randomUUID()}`;
  private readonly db: DatabaseSync;
  private readonly identity: MemoryIdentity;
  private readonly databasePath: string | null;
  private readonly intervalMs: number;
  private readonly limit: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly allowScopeRecovery: boolean;
  private readonly resourceGuard?: ResourceGuard;
  private readonly logger?: (event: MemoryAcquisitionWorkerLog) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentState: MemoryAcquisitionWorkerState = "CREATED";
  private lastCycle: MemoryAcquisitionWorkerCycle | null = null;
  private cycleInFlight = false;

  constructor(options: MemoryAcquisitionWorkerOptions) {
    this.db = options.db;
    this.identity = options.identity;
    this.databasePath = options.databasePath?.trim() || null;
    this.intervalMs = truthyNumber(options.intervalMs, 5_000, 100, 86_400_000);
    this.limit = truthyNumber(options.limit, 20, 1, 100);
    this.leaseMs = truthyNumber(options.leaseMs, 30_000, 1_000, 300_000);
    this.maxAttempts = truthyNumber(options.maxAttempts, 5, 1, 100);
    this.allowScopeRecovery = options.allowScopeRecovery === true;
    this.resourceGuard = options.resourceGuard;
    if (this.allowScopeRecovery && this.identity.project !== GLOBAL_PROJECT) throw new Error("MEMORY_ACQUISITION_GLOBAL_SCOPE_IDENTITY_REQUIRED");
    this.logger = options.logger;
    if (!baeMemoryOutboxSchemaReady(this.db) || !memoryAcquisitionSchemaReady(this.db)) {
      throw new Error("MEMORY_ACQUISITION_WORKER_SCHEMA_UNAVAILABLE");
    }
  }

  state(): MemoryAcquisitionWorkerState { return this.currentState; }
  running(): boolean { return this.currentState === "RUNNING"; }
  lastResult(): MemoryAcquisitionWorkerCycle | null { return this.lastCycle; }
  stats(): BaeMemoryOutboxStats {
    const rows = this.db.prepare("SELECT status,COUNT(*) AS n FROM bae_memory_outbox GROUP BY status").all() as Array<{ status?: unknown; n?: unknown }>;
    return {
      pending: Number(rows.find((row) => row.status === "PENDING")?.n ?? 0),
      processing: Number(rows.find((row) => row.status === "PROCESSING")?.n ?? 0),
      delivered: Number(rows.find((row) => row.status === "DELIVERED")?.n ?? 0),
      quarantined: Number(rows.find((row) => row.status === "QUARANTINED")?.n ?? 0),
    };
  }

  runOnce(): MemoryAcquisitionWorkerCycle {
    if (this.currentState === "STOPPED") throw new Error("MEMORY_ACQUISITION_WORKER_STOPPED");
    // Keep the interval lifecycle safe if the drain implementation becomes
    // asynchronous or a host invokes a cycle from more than one scheduler.
    if (this.cycleInFlight) throw new Error("MEMORY_ACQUISITION_WORKER_CYCLE_IN_FLIGHT");
    this.cycleInFlight = true;
    const cycleId = randomUUID();
    const correlationId = `memory-worker:${this.workerId}:${cycleId}`;
    const startedAt = isoTimestamp();
    let workerReported = false;
    try {
      if (this.resourceGuard) {
        // Refresh admission before each cycle so a stale observation cannot
        // permit background work during a newly detected overload.
        this.resourceGuard.snapshot();
        if (!this.resourceGuard.canRunBackground()) {
          const cycle: MemoryAcquisitionWorkerCycle = {
            status: "DEFERRED", workerId: this.workerId, cycleId, correlationId,
            databasePath: this.databasePath, startedAt, finishedAt: isoTimestamp(),
            delivered: 0, retried: 0, quarantined: 0, error: "RESOURCE_GUARD_DENIED",
          };
          this.lastCycle = cycle;
          this.emit({ event: "cycle_deferred", worker_id: this.workerId, cycle_id: cycleId, correlation_id: correlationId, database_path: this.databasePath ?? undefined, error: cycle.error ?? undefined });
          return cycle;
        }
      }
      this.resourceGuard?.observeBackgroundWorkers(1);
      workerReported = this.resourceGuard !== undefined;
      const result = drainMemoryOutbox(this.db, this.identity, {
        limit: this.limit,
        leaseMs: this.leaseMs,
        maxAttempts: this.maxAttempts,
        autoCreateSchema: false,
        ...(this.allowScopeRecovery ? { allowScopeRecovery: true } : {}),
      });
      const cycle: MemoryAcquisitionWorkerCycle = {
        status: "SUCCEEDED", workerId: this.workerId, cycleId, correlationId,
        databasePath: this.databasePath, startedAt, finishedAt: isoTimestamp(),
        delivered: result.delivered, retried: result.retried, quarantined: result.quarantined, error: null,
      };
      this.lastCycle = cycle;
      this.emit({ event: "cycle_succeeded", worker_id: this.workerId, cycle_id: cycleId, correlation_id: correlationId, database_path: this.databasePath ?? undefined, delivered: result.delivered, retried: result.retried, quarantined: result.quarantined });
      return cycle;
    } catch (error) {
      const reason = safeError(error);
      const cycle: MemoryAcquisitionWorkerCycle = {
        status: "FAILED", workerId: this.workerId, cycleId, correlationId,
        databasePath: this.databasePath, startedAt, finishedAt: isoTimestamp(),
        delivered: 0, retried: 0, quarantined: 0, error: reason,
      };
      this.lastCycle = cycle;
      this.emit({ event: "cycle_failed", worker_id: this.workerId, cycle_id: cycleId, correlation_id: correlationId, database_path: this.databasePath ?? undefined, error: reason });
      return cycle;
    } finally {
      if (workerReported) this.resourceGuard?.observeBackgroundWorkers(0);
      this.cycleInFlight = false;
    }
  }

  start(): this {
    if (this.currentState === "STOPPED") throw new Error("MEMORY_ACQUISITION_WORKER_STOPPED");
    if (this.timer !== null) return this;
    this.currentState = "RUNNING";
    this.emit({ event: "started", worker_id: this.workerId, database_path: this.databasePath ?? undefined });
    this.timer = setInterval(() => {
      if (this.currentState !== "RUNNING") return;
      if (this.cycleInFlight) return;
      this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.currentState !== "STOPPED") {
      this.currentState = "STOPPED";
      this.emit({ event: "stopped", worker_id: this.workerId, database_path: this.databasePath ?? undefined });
    }
  }

  dispose(): void { this.stop(); }

  private emit(event: MemoryAcquisitionWorkerLog): void {
    try { this.logger?.(event); } catch { /* logging is auxiliary to delivery */ }
  }
}

