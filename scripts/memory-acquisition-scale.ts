import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";

import { openStore, migrate } from "../src/core/store.ts";
import { saveRecord } from "../src/core/records.ts";
import { acquireMemory } from "../src/memory-brain/acquisition.ts";
import { createMemoryBrain } from "../src/memory-brain/index.ts";
import { MemoryAcquisitionLedger, type MemoryAcquisitionHostContext } from "../src/memory-brain/acquisition-event.ts";

const sizes = [100, 1_000, 10_000];
const configuredSizes = process.env.BBDB_ACQUISITION_BENCHMARK_SIZES?.split(",").map((value) => Number.parseInt(value.trim(), 10)).filter((value) => Number.isInteger(value) && value > 0);
const benchmarkSizes = configuredSizes !== undefined && configuredSizes.length > 0 ? configuredSizes : sizes;
const DEFAULT_MAX_MS = 60_000;
const SAFETY_MAX_MS = 120_000;
const requestedMaxMs = Number.parseInt(process.env.BBDB_ACQUISITION_BENCHMARK_MAX_MS ?? String(DEFAULT_MAX_MS), 10);
const maxMs = Math.min(Math.max(1, Number.isFinite(requestedMaxMs) ? requestedMaxMs : DEFAULT_MAX_MS), SAFETY_MAX_MS);
const sampleCount = 100;
const resumableMode = process.env.BBDB_ACQUISITION_BENCHMARK_RESUMABLE?.trim().toLowerCase() === "true";
const resumableRoot = process.env.BBDB_ACQUISITION_BENCHMARK_RESUME_ROOT?.trim();

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.floor((ordered.length - 1) * fraction))] ?? null;
}

function summary(values: number[]) {
  if (values.length === 0) return { count: 0, mean_ms: null, median_ms: null, p95_ms: null, max_ms: null };
  return {
    count: values.length,
    mean_ms: values.reduce((sum, value) => sum + value, 0) / values.length,
    median_ms: percentile(values, 0.5),
    p95_ms: percentile(values, 0.95),
    max_ms: Math.max(...values),
  };
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function rssBytes(): number {
  return process.memoryUsage().rss;
}

function scaleEvent(size: number, index: number, identity: { project: string; root: string; session: string }) {
  const eventId = `scale:${size}:${index}`;
  return {
    api_version: "memory-brain.v1" as const,
    event_id: eventId,
    event_type: "scale.user_prompt_submit",
    source: "test" as const,
    source_version: "scale.v2",
    trusted: { ...identity, adapter: "scale-harness" },
    timestamp: new Date().toISOString(),
    payload_type: "user_prompt",
    payload: { text: `Remember disposable scale fact ${index}: protocol SCALE-${size}-${index}.`, explicit_remember: true },
    evidence_metadata: { kind: "test_run" as const, source: "test" as const, summary: "disposable integrated acquisition benchmark" },
    correlation_id: eventId,
    origin_brain: "host" as const,
    consumer: "memory-brain",
    idempotency_key: eventId,
  };
}

function directCoreSample(size: number, count: number, parentDirectory: string): { count: number; totalMs: number; meanMs: number | null } {
  const directory = mkdtempSync(join(parentDirectory, `core-sample-${size}-`));
  const store = openStore({ path: join(directory, "core.sqlite"), schemaCheck: "skip" });
  const identity = { project: `core-sample-${size}`, root: directory, session: `core-sample-${size}` } as const;
  const timings: number[] = [];
  try {
    migrate(store.db);
    for (let index = 0; index < count; index += 1) {
      const eventStarted = performance.now();
      acquireMemory(store.db, identity, {
        text: `Remember disposable scale fact ${index}: protocol SCALE-${size}-${index}.`,
        source: "test",
        explicitRemember: true,
        evidence: { source: "test", kind: "test_run", text: "disposable core timing" },
      });
      timings.push(performance.now() - eventStarted);
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
  const totalMs = timings.reduce((sum, value) => sum + value, 0);
  return { count: timings.length, totalMs, meanMs: timings.length === 0 ? null : totalMs / timings.length };
}

function lockProbe(db: ReturnType<typeof openStore>["db"]): Record<string, unknown> {
  try {
    const busyRow = db.prepare("PRAGMA busy_timeout").get() as Record<string, unknown> | undefined;
    const busyTimeout = busyRow === undefined ? null : Number(Object.values(busyRow)[0]);
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as Record<string, unknown> | undefined;
    const values = checkpoint === undefined ? [] : Object.values(checkpoint).map((value) => Number(value));
    return { status: "OBSERVED", busy_timeout_ms: Number.isFinite(busyTimeout) ? busyTimeout : null, wal_checkpoint_busy: values[0] ?? null, wal_log_frames: values[1] ?? null, wal_checkpointed_frames: values[2] ?? null };
  } catch {
    return { status: "UNAVAILABLE", busy_timeout_ms: null, wal_checkpoint_busy: null, wal_log_frames: null, wal_checkpointed_frames: null };
  }
}

interface ResumableCheckpoint {
  readonly size: number;
  readonly nextIndex: number;
  readonly windows: number;
  readonly completed: number;
  readonly failed: number;
  readonly totalElapsedMs: number;
}

function checkpointPath(directory: string): string { return join(directory, "benchmark-checkpoint.json"); }

function readCheckpoint(path: string, size: number): ResumableCheckpoint {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ResumableCheckpoint>;
    if (parsed.size === size && Number.isInteger(parsed.nextIndex) && parsed.nextIndex >= 0 && parsed.nextIndex <= size) {
      return {
        size,
        nextIndex: parsed.nextIndex,
        windows: Number.isInteger(parsed.windows) && parsed.windows! >= 0 ? parsed.windows! : 0,
        completed: Number.isInteger(parsed.completed) && parsed.completed! >= 0 ? parsed.completed! : parsed.nextIndex,
        failed: Number.isInteger(parsed.failed) && parsed.failed! >= 0 ? parsed.failed! : 0,
        totalElapsedMs: Number.isFinite(parsed.totalElapsedMs) && parsed.totalElapsedMs! >= 0 ? parsed.totalElapsedMs! : 0,
      };
    }
  } catch { /* stale or absent checkpoint is treated as an empty run */ }
  return { size, nextIndex: 0, windows: 0, completed: 0, failed: 0, totalElapsedMs: 0 };
}

function writeCheckpoint(path: string, checkpoint: ResumableCheckpoint): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(checkpoint)}\n`, "utf8");
  renameSync(temporary, path);
}

/**
 * Run a bounded sequence of disposable windows. The checkpoint is written only
 * after ingest returns, so a crash can replay one event but cannot skip one.
 */
function runResumable(size: number) {
  const explicitRoot = resumableRoot === undefined || resumableRoot === "" ? null : resolve(resumableRoot);
  const temporaryRoot = resolve(tmpdir());
  if (explicitRoot !== null && explicitRoot.toLowerCase() !== temporaryRoot.toLowerCase() && !explicitRoot.toLowerCase().startsWith(`${temporaryRoot.toLowerCase()}\\`)) {
    throw new Error("RESUME_ROOT_MUST_BE_UNDER_OS_TEMP");
  }
  const directory = explicitRoot === null
    ? mkdtempSync(join(tmpdir(), `bbdb-memory-acquisition-resumable-${size}-`))
    : join(explicitRoot, `size-${size}`);
  if (explicitRoot !== null) mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, "memory.sqlite");
  const checkpointFile = checkpointPath(directory);
  const identity = { project: `scale-resumable-${size}`, root: directory, session: `bench-resumable-${size}` } as const;
  const checkpoint = readCheckpoint(checkpointFile, size);
  const startingIndex = checkpoint.nextIndex;
  let nextIndex = checkpoint.nextIndex;
  let windows = checkpoint.windows;
  let completed = checkpoint.completed;
  let failed = checkpoint.failed;
  let totalElapsedMs = checkpoint.totalElapsedMs;
  let peakRss = rssBytes();
  let lockMetrics: Record<string, unknown> = { status: "NOT_OBSERVED" };
  const eventTimings: number[] = [];
  const recoveryStarted = performance.now();
  let initialized = existsSync(databasePath);
  try {
    while (nextIndex < size) {
      const windowStarted = performance.now();
      const store = openStore({ path: databasePath, schemaCheck: "skip" });
      const brain = createMemoryBrain({ db: store.db, identity });
      if (!initialized) migrate(store.db);
      const ledger = new MemoryAcquisitionLedger(store.db);
      const ledgerContext: MemoryAcquisitionHostContext = {
        identity,
        adapter: "scale-harness",
        source: "test",
        source_version: "scale.v2",
        consumer: "memory-brain",
        origin_brain: "host",
      };
      try {
        if (!initialized) {
          saveRecord(store.db, {
            kind: "fact",
            project: identity.project,
            title: "Resumable scale benchmark marker",
            body: "The disposable resumable scale benchmark uses a project-scoped proven marker.",
            status: "PROVEN",
            evidence: "disposable benchmark fixture",
            meta: { evidence_kind: "test_run" },
          });
          initialized = true;
        }
        while (nextIndex < size && performance.now() - windowStarted <= maxMs) {
          const index = nextIndex;
          const eventStarted = performance.now();
          try {
            const receipt = ledger.ingest(scaleEvent(size, index, identity), ledgerContext, (memoryEvent) => brain.acquire(memoryEvent, { persistCanonical: false }));
            const duration = performance.now() - eventStarted;
            eventTimings.push(duration);
            if (receipt.status === "FAILED" || receipt.status === "QUARANTINED") failed += 1;
            else completed += 1;
            nextIndex = index + 1;
            totalElapsedMs += duration;
            writeCheckpoint(checkpointFile, { size, nextIndex, windows: windows + 1, completed, failed, totalElapsedMs });
            peakRss = Math.max(peakRss, rssBytes());
          } catch {
            failed += 1;
            nextIndex = index + 1;
            writeCheckpoint(checkpointFile, { size, nextIndex, windows: windows + 1, completed, failed, totalElapsedMs });
          }
        }
        lockMetrics = lockProbe(store.db);
      } finally {
        store.close();
      }
      windows += 1;
      if (nextIndex < size && performance.now() - windowStarted > maxMs) continue;
    }
    const totalElapsed = performance.now() - recoveryStarted;
    const throughput = eventTimings.length > 0 && totalElapsed > 0 ? eventTimings.length / (totalElapsed / 1_000) : null;
    return {
      size,
      mode: "RESUMABLE_WINDOWS",
      status: failed > 0 ? "COMPLETED_WITH_FAILURES" : nextIndex === size ? (startingIndex === size ? "ALREADY_COMPLETE" : "COMPLETED") : "BOUNDED_ABORT",
      resumed_from_checkpoint: startingIndex > 0,
      starting_index: startingIndex,
      completed_events: completed,
      processed_events: completed + failed,
      pending_events: Math.max(0, size - completed - failed),
      failed_events: failed,
      windows,
      per_window_max_ms: maxMs,
      total_elapsed_ms: totalElapsed,
      aggregate_throughput_events_per_sec: throughput,
      acquisition: summary(eventTimings),
      peak_rss_bytes: peakRss,
      recovery_overhead_ms: Math.max(0, totalElapsed - totalElapsedMs),
      queue_metrics: { mode: "checkpointed_synchronous_ledger", pending: Math.max(0, size - completed - failed), depth_observation: "DERIVED_FROM_CHECKPOINT", max_depth: 1 },
      lock_metrics: { ...lockMetrics, lock_wait_ms: "NOT_INSTRUMENTED", lock_wait_observed: false },
      query_count: "NOT_INSTRUMENTED",
      checkpoint: { path: checkpointFile, next_index: nextIndex, durable: true, replay_safe: true },
    };
  } finally {
    if (explicitRoot === null) rmSync(directory, { recursive: true, force: true });
  }
}

function run(size: number) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-memory-acquisition-scale-${size}-`));
  const databasePath = join(directory, "memory.sqlite");
  const store = openStore({ path: databasePath, schemaCheck: "skip" });
  const identity = { project: `scale-${size}`, root: directory, session: `bench-${size}` } as const;
  const brain = createMemoryBrain({ db: store.db, identity });
  const ledger = new MemoryAcquisitionLedger(store.db);
  const ledgerContext: MemoryAcquisitionHostContext = {
    identity,
    adapter: "scale-harness",
    source: "test",
    source_version: "scale.v2",
    consumer: "memory-brain",
    origin_brain: "host",
  };
  const acquisition: number[] = [];
  const failures: Array<{ index: number; code: string }> = [];
  let processedEvents = 0;
  let filteredEvents = 0;
  const started = performance.now();
  const cpuStarted = process.cpuUsage();
  const rssStarted = rssBytes();
  let peakRss = rssStarted;
  const sampleRss = (): number => {
    const current = rssBytes();
    if (current > peakRss) peakRss = current;
    return current;
  };
  let stoppedEarly = false;
  let abortCode: string | null = null;
  let abortEventIndex: number | null = null;
  let abortElapsedMs: number | null = null;
  let lastEventDurationMs: number | null = null;
  let acquisitionTotalMs = 0;
  let sqliteBusyFailures = 0;
  const setupStarted = started;
  let setupFinished = started;

  try {
    migrate(store.db);
    saveRecord(store.db, {
      kind: "fact",
      project: identity.project,
      title: "Scale benchmark marker",
      body: "The disposable scale benchmark uses a project-scoped proven marker.",
      status: "PROVEN",
      evidence: "disposable benchmark fixture",
      meta: { evidence_kind: "test_run" },
    });
    setupFinished = performance.now();
    sampleRss();

    for (let index = 0; index < size; index += 1) {
      if (performance.now() - started > maxMs) {
        stoppedEarly = true;
        abortCode = "TIME_BUDGET_EXCEEDED";
        abortEventIndex = index;
        abortElapsedMs = performance.now() - started;
        break;
      }
      const eventStarted = performance.now();
      try {
        const receipt = ledger.ingest(scaleEvent(size, index, identity), ledgerContext, (memoryEvent) => brain.acquire(memoryEvent, { persistCanonical: false }));
        processedEvents += 1;
        if (receipt.status === "FILTERED") filteredEvents += 1;
        if (receipt.status !== "ACQUIRED" && receipt.status !== "FILTERED") {
          failures.push({ index, code: receipt.reason.slice(0, 120) });
        }
        lastEventDurationMs = performance.now() - eventStarted;
        acquisitionTotalMs += lastEventDurationMs;
        if (receipt.status === "ACQUIRED" || receipt.status === "FILTERED") acquisition.push(lastEventDurationMs);
        sampleRss();
      } catch (error) {
        processedEvents += 1;
        if (error instanceof Error && /SQLITE_BUSY|database is locked/iu.test(error.message)) sqliteBusyFailures += 1;
        failures.push({ index, code: error instanceof Error ? error.name : "UNKNOWN_ERROR" });
        sampleRss();
      }
    }

    const retrieval: number[] = [];
    const delivery: number[] = [];
    const samples = Math.min(sampleCount, acquisition.length);
    for (let index = 0; index < samples; index += 1) {
      const retrievalStarted = performance.now();
      brain.retrieve({ query: `scale benchmark marker ${index}` });
      retrieval.push(performance.now() - retrievalStarted);

      const deliveryStarted = performance.now();
      brain.deliver(`scale benchmark marker ${index}`, { maxRecords: 1, maxChars: 1_500 });
      delivery.push(performance.now() - deliveryStarted);
      sampleRss();
    }

    const rss = sampleRss();
    const cpu = process.cpuUsage(cpuStarted);
    const retrievalTotalMs = retrieval.reduce((sum, value) => sum + value, 0);
    const deliveryTotalMs = delivery.reduce((sum, value) => sum + value, 0);
    const coreSample = directCoreSample(size, Math.min(100, acquisition.length), directory);
    const diagnosticStarted = performance.now();
    const locks = lockProbe(store.db);
    const diagnosticMs = performance.now() - diagnosticStarted;
    return {
      size,
      status: stoppedEarly ? "BOUNDED_ABORT" : failures.length > 0 ? "COMPLETED_WITH_FAILURES" : "COMPLETED",
      abort_code: abortCode,
      abort_reason: abortCode === "TIME_BUDGET_EXCEEDED" ? `elapsed exceeded ${maxMs}ms before event ${abortEventIndex ?? processedEvents}` : null,
      abort_event_index: abortEventIndex,
      abort_elapsed_ms: abortElapsedMs,
      elapsed_ms: performance.now() - started,
      worker_state: stoppedEarly ? "BOUNDED_ABORT" : failures.length > 0 ? "COMPLETED_WITH_FAILURES" : "COMPLETED",
      process_exit_code: 0,
      processed_events: processedEvents,
      pending_events: Math.max(0, size - processedEvents),
      failed_events: failures.length,
      filtered_events: filteredEvents,
      failures: failures.slice(0, 10),
      max_ms: maxMs,
      last_event_duration_ms: lastEventDurationMs,
      acquisition: summary(acquisition),
      retrieval: summary(retrieval),
      delivery: summary(delivery),
      rss_bytes: rss,
      rss_delta_bytes: rss - rssStarted,
      peak_rss_bytes: peakRss,
      peak_rss_delta_bytes: peakRss - rssStarted,
      cpu_user_ms: cpu.user / 1_000,
      cpu_system_ms: cpu.system / 1_000,
      queue_metrics: {
        mode: "ledger_synchronous_acquire",
        pending: Math.max(0, size - processedEvents),
        retries: 0,
        max_depth: 1,
        depth_observation: "DERIVED_FROM_SYNCHRONOUS_LEDGER",
        lock_contention: "NOT_OBSERVED",
      },
      database_bytes: fileBytes(databasePath) + fileBytes(`${databasePath}-wal`) + fileBytes(`${databasePath}-shm`),
      stage_timings_ms: {
        setup: Math.max(0, setupFinished - setupStarted),
        acquisition: acquisitionTotalMs,
        retrieval: retrievalTotalMs,
        delivery: deliveryTotalMs,
        diagnostics: diagnosticMs,
      },
      trace_overhead_sample: {
        sample_count: coreSample.count,
        direct_core_mean_ms: coreSample.meanMs,
        ledger_brain_mean_ms: coreSample.count === 0 ? null : acquisition.slice(0, coreSample.count).reduce((sum, value) => sum + value, 0) / coreSample.count,
        estimated_trace_and_ledger_overhead_ms: coreSample.count === 0 || coreSample.meanMs === null ? null : acquisition.slice(0, coreSample.count).reduce((sum, value) => sum + value, 0) / coreSample.count - coreSample.meanMs,
      },
      lock_metrics: { ...locks, sqlite_busy_failures: sqliteBusyFailures, lock_wait_ms: "NOT_INSTRUMENTED", lock_wait_observed: false },
    };
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const results = benchmarkSizes.map(resumableMode ? runResumable : run);
console.log(JSON.stringify({
  benchmark: "memory-acquisition-scale",
  database: "disposable",
  mode: resumableMode ? "RESUMABLE_WINDOWS" : "SINGLE_WINDOW",
  default_max_ms: DEFAULT_MAX_MS,
  safety_max_ms: SAFETY_MAX_MS,
  configured_max_ms: maxMs,
  max_ms: maxMs,
  results,
}, null, 2));
