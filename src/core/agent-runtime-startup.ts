import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  attachProcess,
  listProcesses,
  reconcileRuns,
  registerRun,
  type AgentProcess,
  type AgentProcessInspector,
} from "./agent-runtime-registry.ts";
import {
  discoverLocalProcesses,
  type LocalProcessSnapshot,
  type RawProcessListProvider,
} from "./local-process-discovery.ts";

const HARNESS_ENV = ["BBDB_TEST_HARNESS_CONTEXT", "BBDB_TEST_RUN_ID", "BBDB_TEST_HARNESS_RUN_ID"] as const;
const MAX_PROCESS_ROWS = 500;

export interface AgentRuntimeStartupOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  provider?: RawProcessListProvider;
  now?: Date;
  limit?: number;
  shouldContinue?: () => boolean;
}

export interface AgentRuntimeStartupResult {
  status: "SKIPPED" | "RECONCILED";
  reason?: "TEST_HARNESS" | "UNSUPPORTED_PLATFORM" | "STORE_CLOSED";
  platform: NodeJS.Platform;
  discovered: number;
  checked: number;
  running: number;
  interrupted: number;
  unknown: number;
  stale: number;
}

export function isAgentRuntimeTestHarness(env: Record<string, string | undefined> = process.env): boolean {
  return HARNESS_ENV.some((key) => (env[key] ?? "").trim() !== "");
}

function processIndex(snapshots: readonly LocalProcessSnapshot[]): Map<number, LocalProcessSnapshot> {
  return new Map(snapshots.map((item) => [item.pid, item]));
}

function processInspector(index: ReadonlyMap<number, LocalProcessSnapshot>): AgentProcessInspector {
  return (process: AgentProcess) => {
    const observed = index.get(process.pid);
    const now = new Date().toISOString();
    if (observed === undefined) return { state: "MISSING", observedAt: now };
    if (observed.process_created_at === null) return { state: "UNKNOWN", observedAt: now, reason: "CREATION_TIME_UNAVAILABLE" };
    if (process.executable_path === null || observed.executable_path === null) {
      return { state: "UNKNOWN", observedAt: now, reason: "EXECUTABLE_IDENTITY_UNAVAILABLE" };
    }
    if (observed.process_created_at !== process.process_created_at) {
      return { state: "IDENTITY_MISMATCH", observedAt: observed.observed_at, actualCreatedAt: observed.process_created_at };
    }
    if (process.executable_path.toLowerCase() !== observed.executable_path.toLowerCase()) {
      return { state: "IDENTITY_MISMATCH", observedAt: observed.observed_at, actualCreatedAt: observed.process_created_at };
    }
    return {
      state: "ALIVE",
      pid: observed.pid,
      processCreatedAt: observed.process_created_at,
      observedAt: observed.observed_at,
      executablePath: observed.executable_path,
      ppid: observed.ppid,
      parentProcessCreatedAt: observed.parent_process_created_at,
      workingDirectory: observed.working_directory,
    };
  };
}

function confidenceOf(snapshot: LocalProcessSnapshot): number {
  if (snapshot.confidence === "HIGH") return 0.9;
  if (snapshot.confidence === "MEDIUM") return 0.55;
  return 0;
}

function isSupportedRuntime(snapshot: LocalProcessSnapshot): boolean {
  return snapshot.runtime !== "UNKNOWN"
    && snapshot.process_created_at !== null
    && snapshot.executable_path !== null
    && snapshot.confidence !== "UNKNOWN";
}

/** One bounded local snapshot registers recognizable processes and reconciles open runs. */
export async function reconcileDiscoveredAgentRuns(
  db: DatabaseSync,
  options: AgentRuntimeStartupOptions = {},
): Promise<AgentRuntimeStartupResult> {
  const platform = options.platform ?? process.platform;
  const skipped = (reason: AgentRuntimeStartupResult["reason"]): AgentRuntimeStartupResult => ({
    status: "SKIPPED", ...(reason === undefined ? {} : { reason }), platform,
    discovered: 0, checked: 0, running: 0, interrupted: 0, unknown: 0, stale: 0,
  });
  if (isAgentRuntimeTestHarness(options.env ?? process.env)) return skipped("TEST_HARNESS");
  if (platform !== "win32") return skipped("UNSUPPORTED_PLATFORM");
  if (options.shouldContinue !== undefined && !options.shouldContinue()) return skipped("STORE_CLOSED");

  const snapshots = await discoverLocalProcesses({
    platform,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (options.shouldContinue !== undefined && !options.shouldContinue()) return skipped("STORE_CLOSED");

  if (snapshots.length === 0) {
    const observedAt = (options.now ?? new Date()).toISOString();
    const reconciled = reconcileRuns(db, () => ({
      state: "UNKNOWN",
      observedAt,
      reason: "EMPTY_PROCESS_SNAPSHOT",
    }), {
      limit: Math.max(1, Math.min(MAX_PROCESS_ROWS, Math.trunc(options.limit ?? 100))),
      now: observedAt,
    });
    return { status: "RECONCILED", platform, discovered: 0, ...reconciled };
  }

  const indexed = processIndex(snapshots);
  const existing = listProcesses(db, { limit: MAX_PROCESS_ROWS });
  const known = new Set(existing.map((item) => `${item.pid}\0${item.process_created_at}`));
  let discovered = 0;
  for (const snapshot of snapshots) {
    if (!isSupportedRuntime(snapshot)) continue;
    const identityKey = `${snapshot.pid}\0${snapshot.process_created_at}`;
    if (known.has(identityKey)) continue;
    const runId = `run_${createHash("sha256").update(identityKey).digest("hex").slice(0, 40)}`;
    const confidence = confidenceOf(snapshot);
    const inference = snapshot.runtime === "OLLAMA" || snapshot.runtime === "LLAMA_SERVER";
    registerRun(db, {
      runId,
      runtime: snapshot.runtime,
      ...(inference ? { provider: "LOCAL_INFERENCE" } : {}),
      startedAt: snapshot.process_created_at!,
      workingDirectory: snapshot.working_directory,
      status: "ATTACHED",
      source: snapshot.source,
      confidence,
      eventIdempotencyKey: `process-discovery-run:${runId}`,
    });
    attachProcess(db, runId, {
      pid: snapshot.pid,
      processCreatedAt: snapshot.process_created_at!,
      ppid: snapshot.ppid,
      parentProcessCreatedAt: snapshot.parent_process_created_at,
      executablePath: snapshot.executable_path,
      workingDirectory: snapshot.working_directory,
      role: inference ? "INFERENCE" : "AGENT",
      source: snapshot.source,
      confidence,
      observedAt: snapshot.observed_at,
      idempotencyKey: `process-discovery-link:${runId}:${identityKey}`,
    });
    known.add(identityKey);
    discovered += 1;
  }

  if (options.shouldContinue !== undefined && !options.shouldContinue()) return skipped("STORE_CLOSED");
  const reconciled = reconcileRuns(db, processInspector(indexed), {
    limit: Math.max(1, Math.min(MAX_PROCESS_ROWS, Math.trunc(options.limit ?? 100))),
    ...(options.now === undefined ? {} : { now: options.now.toISOString() }),
  });
  return { status: "RECONCILED", platform, discovered, ...reconciled };
}
