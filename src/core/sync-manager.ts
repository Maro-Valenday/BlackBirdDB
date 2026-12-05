/** Explicit opt-in lifecycle around the existing syncOnce protocol. */
import type { Store } from "./store.ts";
import { syncOnce, type SyncConfig } from "./sync.ts";

export type SyncManagerState = "DISABLED" | "STOPPED" | "RUNNING" | "DEGRADED" | "BLOCKED";

export interface SyncManagerOptions {
  enabled?: boolean;
  intervalMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
  dryRun?: boolean;
  onEvent?: (event: { type: "start" | "success" | "retry" | "stop" | "blocked"; attempt: number; error?: string; delayMs?: number }) => void;
}

export interface SyncManagerStatus {
  state: SyncManagerState;
  running: boolean;
  enabled: boolean;
  dry_run: boolean;
  attempts: number;
  retries: number;
  last_error: string | null;
  last_result: { pushed: number; pulled: number; conflicts: number } | null;
  cursor_state: Array<{ peer_id: string; remote_cursor: string; pushed_cursor: string; sync_status: string; updated_at: string }>;
}

export interface SyncManager {
  start(): void;
  stop(): Promise<void>;
  runOnce(options?: { dryRun?: boolean }): Promise<SyncManagerStatus>;
  status(): SyncManagerStatus;
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(min, Math.min(max, Math.trunc(value)));
}

export function createSyncManager(store: Store, config: SyncConfig, options: SyncManagerOptions = {}): SyncManager {
  const enabled = options.enabled === true;
  const dryRun = options.dryRun === true;
  const interval = bounded(options.intervalMs, 30_000, 10, 86_400_000);
  const maxBackoff = bounded(options.maxBackoffMs, 300_000, interval, 3_600_000);
  const maxAttempts = bounded(options.maxAttempts, 3, 1, 100);
  let state: SyncManagerState = enabled ? "STOPPED" : "DISABLED";
  let active = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<SyncManagerStatus> | undefined;
  let attempts = 0;
  let retries = 0;
  let lastError: string | null = null;
  let lastResult: SyncManagerStatus["last_result"] = null;
  let backoff = interval;
  const emit = (event: Parameters<NonNullable<SyncManagerOptions["onEvent"]>>[0]) => options.onEvent?.(event);

  const cursorState = (): SyncManagerStatus["cursor_state"] => {
    const exists = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_sync_peer_cursors'").get();
    if (exists === undefined) return [];
    return store.db.prepare("SELECT peer_id,remote_cursor,pushed_cursor,sync_status,updated_at FROM bb_sync_peer_cursors ORDER BY peer_id").all() as SyncManagerStatus["cursor_state"];
  };
  const snapshot = (): SyncManagerStatus => ({ state, running: active, enabled, dry_run: dryRun, attempts, retries, last_error: lastError, last_result: lastResult, cursor_state: cursorState() });
  const run = async (): Promise<SyncManagerStatus> => {
    if (state === "BLOCKED") return snapshot();
    if (inFlight !== undefined) return inFlight;
    inFlight = (async () => {
      attempts += 1;
      if (!enabled || (dryRun && options.dryRun !== false)) {
        state = enabled ? "STOPPED" : "DISABLED";
        return snapshot();
      }
      try {
        const result = await syncOnce(store, config);
        lastResult = result;
        lastError = null;
        retries = 0;
        backoff = interval;
        state = "RUNNING";
        emit({ type: "success", attempt: attempts });
        return snapshot();
      } catch (error) {
        retries += 1;
        lastError = error instanceof Error ? error.name : "SYNC_FAILED";
        state = retries >= maxAttempts ? "BLOCKED" : "DEGRADED";
        const delay = Math.min(maxBackoff, backoff);
        backoff = Math.min(maxBackoff, Math.max(interval, backoff * 2));
        emit(retries >= maxAttempts ? { type: "blocked", attempt: attempts, error: lastError } : { type: "retry", attempt: attempts, error: lastError, delayMs: delay });
        return snapshot();
      } finally { inFlight = undefined; }
    })();
    return inFlight;
  };
  const schedule = (delay: number): void => { if (!stopped && active && state !== "BLOCKED") timer = setTimeout(() => { void run().then(() => { if (active && state !== "BLOCKED") schedule(state === "DEGRADED" ? Math.min(maxBackoff, backoff) : interval); }); }, delay); };
  return {
    start(): void {
      if (!enabled || active) return;
      active = true;
      stopped = false;
      retries = 0;
      lastError = null;
      backoff = interval;
      state = "RUNNING";
      emit({ type: "start", attempt: attempts });
      void run().then(() => { if (active && state !== "BLOCKED") schedule(interval); });
    },
    async stop(): Promise<void> {
      if (!active) { if (enabled) state = "STOPPED"; return; }
      stopped = true; active = false; state = "STOPPED";
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (inFlight !== undefined) await inFlight;
      emit({ type: "stop", attempt: attempts });
    },
    async runOnce(runOptions = {}): Promise<SyncManagerStatus> {
      if (runOptions.dryRun === true || dryRun) return { ...snapshot(), dry_run: true };
      if (!enabled) return snapshot();
      return run();
    },
    status: snapshot,
  };
}
