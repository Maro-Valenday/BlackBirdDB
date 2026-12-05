import { cpus, freemem, loadavg, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";

export type ResourceState = "NORMAL" | "ELEVATED" | "HIGH" | "CRITICAL" | "RECOVERING";
export type GuardMode = "DISABLED" | "OBSERVE_ONLY" | "ASSISTED_RECOVERY" | "AUTO_RECOVERY";

export interface ResourceMetrics {
  cpuLoad: number | null;
  availableMemoryBytes: number | null;
  proxyRssBytes: number | null;
  heapUsedBytes: number | null;
  eventLoopLagMs: number | null;
  diskLatencyMs: number | null;
  sqliteBusyCount: number | null;
  activeRequests: number;
  openSseStreams: number;
  queueLength: number;
  oldestQueueAgeMs: number | null;
  upstreamWaitMs: number | null;
  backgroundWorkers: number;
}

export interface ResourceThresholds {
  elevatedCpuLoad: number;
  highCpuLoad: number;
  criticalCpuLoad: number;
  elevatedMemoryFreeRatio: number;
  highMemoryFreeRatio: number;
  criticalMemoryFreeRatio: number;
  elevatedEventLoopLagMs: number;
  highEventLoopLagMs: number;
  criticalEventLoopLagMs: number;
  elevatedQueueLength: number;
  highQueueLength: number;
  criticalQueueLength: number;
  elevatedOldestQueueAgeMs: number;
  highOldestQueueAgeMs: number;
  criticalOldestQueueAgeMs: number;
}

export interface ResourceSnapshot {
  state: ResourceState;
  mode: GuardMode;
  sampledAt: string;
  metrics: ResourceMetrics;
  unknownSignals: string[];
  reasons: string[];
  backgroundAllowed: boolean;
  recoveryProgress: number;
}

export interface ResourceSampler {
  sample(): Partial<Omit<ResourceMetrics, "activeRequests" | "openSseStreams" | "queueLength" | "oldestQueueAgeMs" | "upstreamWaitMs" | "backgroundWorkers">>;
}

export interface ResourceGuardOptions {
  mode?: GuardMode;
  thresholds?: Partial<ResourceThresholds>;
  sampler?: ResourceSampler;
  now?: () => number;
  totalMemoryBytes?: () => number | null;
  maxQueueLength?: number;
}

const DEFAULT_THRESHOLDS: ResourceThresholds = {
  elevatedCpuLoad: 0.75,
  highCpuLoad: 1.0,
  criticalCpuLoad: 1.5,
  elevatedMemoryFreeRatio: 0.20,
  highMemoryFreeRatio: 0.10,
  criticalMemoryFreeRatio: 0.05,
  elevatedEventLoopLagMs: 40,
  highEventLoopLagMs: 100,
  criticalEventLoopLagMs: 250,
  elevatedQueueLength: 8,
  highQueueLength: 32,
  criticalQueueLength: 64,
  elevatedOldestQueueAgeMs: 1_000,
  highOldestQueueAgeMs: 5_000,
  criticalOldestQueueAgeMs: 30_000,
};

let defaultEventLoopHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
const defaultSampler: ResourceSampler = {
  sample() {
    let eventLoopLagMs: number | null = null;
    try {
      // Keep one monitor alive between samples. Enabling and disabling a new
      // histogram inside the same tick produces no observation and silently
      // turns event-loop lag into UNKNOWN on every request.
      defaultEventLoopHistogram ??= monitorEventLoopDelay({ resolution: 20 });
      defaultEventLoopHistogram.enable();
      const mean = defaultEventLoopHistogram.mean;
      eventLoopLagMs = Number.isFinite(mean) ? mean / 1e6 : null;
      defaultEventLoopHistogram.reset();
    } catch { /* metric remains UNKNOWN */ }
    const rawLoad = process.platform === "win32" ? null : Number(loadavg()[0] ?? 0);
    const cpuCount = Math.max(1, cpus().length);
    const cores = rawLoad !== null && Number.isFinite(rawLoad) ? rawLoad / cpuCount : null;
    return {
      cpuLoad: cores,
      availableMemoryBytes: Number.isFinite(freemem()) ? freemem() : null,
      proxyRssBytes: Number.isFinite(process.memoryUsage().rss) ? process.memoryUsage().rss : null,
      heapUsedBytes: Number.isFinite(process.memoryUsage().heapUsed) ? process.memoryUsage().heapUsed : null,
      eventLoopLagMs,
      diskLatencyMs: null,
      sqliteBusyCount: null,
    };
  },
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export class ResourceGuard {
  readonly mode: GuardMode;
  private readonly thresholds: ResourceThresholds;
  private readonly sampler: ResourceSampler;
  private readonly now: () => number;
  private readonly totalMemory: () => number | null;
  private readonly maxQueueLength: number;
  private state: ResourceState = "NORMAL";
  private recoveryProgress = 0;
  private activeRequests = 0;
  private openSseStreams = 0;
  private backgroundWorkers = 0;
  private sqliteBusyCount = 0;
  private queue: number[] = [];
  private upstreamWaitMs: number | null = null;
  private latest: ResourceSnapshot;

  constructor(options: ResourceGuardOptions = {}) {
    this.mode = options.mode ?? "OBSERVE_ONLY";
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) };
    this.sampler = options.sampler ?? defaultSampler;
    this.now = options.now ?? Date.now;
    this.totalMemory = options.totalMemoryBytes ?? (() => {
      const value = totalmem();
      return Number.isFinite(value) && value > 0 ? value : null;
    });
    this.maxQueueLength = Math.max(1, Math.min(10_000, Math.trunc(options.maxQueueLength ?? 128)));
    this.latest = this.snapshot();
  }

  observeRequestStarted(): void { this.activeRequests += 1; }
  observeRequestFinished(): void { this.activeRequests = Math.max(0, this.activeRequests - 1); }
  observeSseStarted(): void { this.openSseStreams += 1; }
  observeSseFinished(): void { this.openSseStreams = Math.max(0, this.openSseStreams - 1); }
  observeSqliteBusy(): void { this.sqliteBusyCount += 1; }
  observeBackgroundWorkers(count: number): void { this.backgroundWorkers = Math.max(0, Math.trunc(count)); }
  observeUpstreamWait(ms: number | null): void { this.upstreamWaitMs = finiteOrNull(ms); }

  enqueue(now = this.now()): boolean {
    if (this.queue.length >= this.maxQueueLength) return false;
    this.queue.push(now);
    return true;
  }
  dequeue(): void { this.queue.shift(); }

  canRunBackground(): boolean { return this.mode !== "DISABLED" && (this.state === "NORMAL" || this.state === "ELEVATED"); }

  snapshot(): ResourceSnapshot {
    const sampled = this.sampler.sample();
    const metrics: ResourceMetrics = {
      cpuLoad: finiteOrNull(sampled.cpuLoad),
      availableMemoryBytes: finiteOrNull(sampled.availableMemoryBytes),
      proxyRssBytes: finiteOrNull(sampled.proxyRssBytes),
      heapUsedBytes: finiteOrNull(sampled.heapUsedBytes),
      eventLoopLagMs: finiteOrNull(sampled.eventLoopLagMs),
      diskLatencyMs: finiteOrNull(sampled.diskLatencyMs),
      sqliteBusyCount: this.sqliteBusyCount + (finiteOrNull(sampled.sqliteBusyCount) ?? 0),
      activeRequests: this.activeRequests,
      openSseStreams: this.openSseStreams,
      queueLength: this.queue.length,
      oldestQueueAgeMs: this.queue.length === 0 ? null : Math.max(0, this.now() - this.queue[0]),
      upstreamWaitMs: this.upstreamWaitMs,
      backgroundWorkers: this.backgroundWorkers,
    };
    const unknownSignals = Object.entries({
      cpuLoad: metrics.cpuLoad,
      availableMemoryBytes: metrics.availableMemoryBytes,
      proxyRssBytes: metrics.proxyRssBytes,
      heapUsedBytes: metrics.heapUsedBytes,
      eventLoopLagMs: metrics.eventLoopLagMs,
      diskLatencyMs: metrics.diskLatencyMs,
      sqliteBusyCount: metrics.sqliteBusyCount,
      oldestQueueAgeMs: metrics.oldestQueueAgeMs,
      upstreamWaitMs: metrics.upstreamWaitMs,
    }).filter(([, value]) => value === null).map(([key]) => key);
    const reasons: string[] = [];
    const memoryRatio = metrics.availableMemoryBytes === null || this.totalMemory() === null ? null : metrics.availableMemoryBytes / this.totalMemory()!;
    const severity: ResourceState = this.classify(metrics, memoryRatio, reasons);
    if (severity === "NORMAL" && this.state !== "NORMAL") {
      this.recoveryProgress = Math.min(1, this.recoveryProgress + 0.25);
      this.state = this.recoveryProgress >= 1 ? "NORMAL" : "RECOVERING";
    } else if (severity !== "NORMAL") {
      this.state = severity;
      this.recoveryProgress = 0;
    }
    this.latest = { state: this.state, mode: this.mode, sampledAt: new Date(this.now()).toISOString(), metrics, unknownSignals, reasons, backgroundAllowed: this.canRunBackground(), recoveryProgress: this.recoveryProgress };
    return this.latest;
  }

  latestSnapshot(): ResourceSnapshot { return this.latest; }

  private classify(metrics: ResourceMetrics, memoryRatio: number | null, reasons: string[]): ResourceState {
    let critical = 0; let high = 0; let elevated = 0;
    const score = (value: number | null, e: number, h: number, c: number, name: string): void => {
      if (value === null) return;
      if (value >= c) { critical += 1; reasons.push(`${name}:critical`); }
      else if (value >= h) { high += 1; reasons.push(`${name}:high`); }
      else if (value >= e) { elevated += 1; reasons.push(`${name}:elevated`); }
    };
    score(metrics.cpuLoad, this.thresholds.elevatedCpuLoad, this.thresholds.highCpuLoad, this.thresholds.criticalCpuLoad, "cpu");
    score(metrics.eventLoopLagMs, this.thresholds.elevatedEventLoopLagMs, this.thresholds.highEventLoopLagMs, this.thresholds.criticalEventLoopLagMs, "event_loop");
    score(metrics.queueLength, this.thresholds.elevatedQueueLength, this.thresholds.highQueueLength, this.thresholds.criticalQueueLength, "queue");
    score(metrics.oldestQueueAgeMs, this.thresholds.elevatedOldestQueueAgeMs, this.thresholds.highOldestQueueAgeMs, this.thresholds.criticalOldestQueueAgeMs, "queue_age");
    if (memoryRatio !== null) {
      const free = memoryRatio;
      if (free <= this.thresholds.criticalMemoryFreeRatio) { critical += 1; reasons.push("memory:critical"); }
      else if (free <= this.thresholds.highMemoryFreeRatio) { high += 1; reasons.push("memory:high"); }
      else if (free <= this.thresholds.elevatedMemoryFreeRatio) { elevated += 1; reasons.push("memory:elevated"); }
    }
    if (critical >= 1 || (high >= 2 && metrics.queueLength >= this.thresholds.highQueueLength)) return "CRITICAL";
    if (high >= 1 || elevated >= 2) return "HIGH";
    if (elevated >= 1) return "ELEVATED";
    return "NORMAL";
  }
}

export function createResourceGuard(options: ResourceGuardOptions = {}): ResourceGuard { return new ResourceGuard(options); }
