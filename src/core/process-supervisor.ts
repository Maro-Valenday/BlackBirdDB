import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import {
  attachProcess as attachRegistryProcess,
  markProcessExited,
  recordEvent as recordRegistryEvent,
  registerRun,
  updateRunLifecycle,
} from "./agent-runtime-registry.ts";
import {
  discoverLocalProcesses,
  processIdentityOf,
  type LocalProcessSnapshot,
  type ProcessIdentity,
} from "./local-process-discovery.ts";

export type SupervisedProcessRole = "AGENT" | "TOOL";
export type SupervisedFinalStatus = "COMPLETED" | "FAILED" | "INTERRUPTED";

export interface SupervisedProcessRecord {
  runtime: string;
  working_directory?: string | null;
  session_id?: string | null;
  source?: string;
  source_confidence?: number;
}

export interface SupervisedProcessCallbacks {
  registerStarting(input: SupervisedProcessRecord): Promise<{ run_id: string }> | { run_id: string };
  attachProcess(runId: string, process: ProcessIdentity & {
    ppid: number | null;
    parent_process_created_at: string | null;
    role: SupervisedProcessRole;
    source: "SUPERVISOR";
    confidence: number;
    source_confidence: number;
  }): Promise<void> | void;
  recordEvent(runId: string, event: {
    event_type: "PROCESS_ATTACHED" | "PROCESS_MISSING" | "PROCESS_EXITED";
    timestamp: string;
    source: "SUPERVISOR";
    confidence: number;
    exit_code: number | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> | void;
  finishRun(runId: string, outcome: {
    status: SupervisedFinalStatus;
    ended_at: string;
    exit_code: number | null;
    reason?: string;
  }): Promise<void> | void;
}

export interface SupervisedProcessHandle {
  run_id: string;
  child: ChildProcess;
  identity: ProcessIdentity | null;
  completed: Promise<{ status: SupervisedFinalStatus; ended_at: string; exit_code: number | null; signal: NodeJS.Signals | null }>;
}

export interface StartSupervisedProcessInput {
  record: SupervisedProcessRecord;
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  role: SupervisedProcessRole;
  callbacks: SupervisedProcessCallbacks;
  processProvider?: (pid: number) => Promise<LocalProcessSnapshot[]>;
  spawnOptions?: Omit<SpawnOptions, "shell" | "cwd" | "env">;
}

function invokeSafely(action: () => Promise<void> | void): void {
  try { void Promise.resolve(action()).catch(() => undefined); } catch { /* the child lifecycle must continue if persistence is unavailable */ }
}

async function spawnedIdentity(
  pid: number,
  provider?: (pid: number) => Promise<LocalProcessSnapshot[]>,
): Promise<{ identity: ProcessIdentity; ppid: number | null; parentProcessCreatedAt: string | null } | null> {
  try {
    const snapshots = provider === undefined ? await discoverLocalProcesses() : await provider(pid);
    const snapshot = snapshots.find((item) => item.pid === pid);
    const identity = processIdentityOf(snapshot);
    return identity === null || snapshot === undefined ? null : {
      identity,
      ppid: snapshot.ppid,
      parentProcessCreatedAt: snapshot.parent_process_created_at,
    };
  } catch {
    return null;
  }
}

/** Optional launcher; registers STARTING before spawning and never stores args or output. */
export async function startSupervisedProcess(input: StartSupervisedProcessInput): Promise<SupervisedProcessHandle> {
  if (input.command.trim() === "" || input.command.includes("\0")) throw new TypeError("command must be a non-empty executable path");
  const record: SupervisedProcessRecord = {
    runtime: input.record.runtime,
    ...(input.cwd === undefined ? {} : { working_directory: input.cwd }),
    ...(input.record.session_id === undefined ? {} : { session_id: input.record.session_id }),
    source: "SUPERVISOR",
    source_confidence: 1,
  };
  const registered = await input.callbacks.registerStarting(record);
  if (typeof registered.run_id !== "string" || registered.run_id.trim() === "") throw new Error("registry did not return a run_id");

  let child: ChildProcess;
  try {
    child = spawn(input.command, [...(input.args ?? [])], {
      ...input.spawnOptions,
      cwd: input.cwd,
      env: input.env,
      shell: false,
      windowsHide: true,
    });
  } catch (error) {
    const endedAt = new Date().toISOString();
    invokeSafely(() => input.callbacks.finishRun(registered.run_id, { status: "FAILED", ended_at: endedAt, exit_code: null, reason: "spawn_failed" }));
    throw error;
  }

  let spawnError = false;
  const completed = new Promise<Awaited<SupervisedProcessHandle["completed"]>>((resolve) => {
    child.once("error", () => { spawnError = true; });
    child.once("close", (code, signal) => {
      const endedAt = new Date().toISOString();
      const exitCode = spawnError ? null : typeof code === "number" ? code : null;
      const status: SupervisedFinalStatus = spawnError
        ? "FAILED"
        : exitCode === 0
          ? "COMPLETED"
          : exitCode !== null
            ? "FAILED"
            : "INTERRUPTED";
      invokeSafely(() => input.callbacks.recordEvent(registered.run_id, {
        event_type: "PROCESS_EXITED",
        timestamp: endedAt,
        source: "SUPERVISOR",
        confidence: 1,
        exit_code: exitCode,
        metadata: { outcome: status, ...(signal === null ? {} : { signal }) },
      }));
      invokeSafely(() => input.callbacks.finishRun(registered.run_id, {
        status,
        ended_at: endedAt,
        exit_code: exitCode,
        ...(signal === null ? {} : { reason: `signal:${signal}` }),
      }));
      resolve({ status, ended_at: endedAt, exit_code: exitCode, signal });
    });
  });

  const identity = typeof child.pid === "number" && child.exitCode === null && child.signalCode === null
    ? await spawnedIdentity(child.pid, input.processProvider)
    : null;
  const stillLive = child.exitCode === null && child.signalCode === null;
  if (identity !== null && stillLive) {
    invokeSafely(() => input.callbacks.attachProcess(registered.run_id, {
      ...identity.identity,
      ppid: identity.ppid,
      parent_process_created_at: identity.parentProcessCreatedAt,
      role: input.role,
      source: "SUPERVISOR",
      confidence: 1,
      source_confidence: 1,
    }));
    invokeSafely(() => input.callbacks.recordEvent(registered.run_id, {
      event_type: "PROCESS_ATTACHED",
      timestamp: new Date().toISOString(),
      source: "SUPERVISOR",
      confidence: 1,
      exit_code: null,
      metadata: { pid: identity.identity.pid, role: input.role },
    }));
  } else {
    invokeSafely(() => input.callbacks.recordEvent(registered.run_id, {
      event_type: "PROCESS_MISSING",
      timestamp: new Date().toISOString(),
      source: "SUPERVISOR",
      confidence: 0,
      exit_code: null,
      metadata: { reason: "spawn_identity_not_confirmed" },
    }));
  }

  return { run_id: registered.run_id, child, identity: identity !== null && stillLive ? identity.identity : null, completed };
}

/** Convenience adapter that persists supervised runs and process identity in the supplied BBDB store. */
export async function startRegistrySupervisedProcess(
  db: DatabaseSync,
  input: Omit<StartSupervisedProcessInput, "callbacks">,
): Promise<SupervisedProcessHandle> {
  let attachedIdentity: ProcessIdentity | null = null;
  return startSupervisedProcess({
    ...input,
    callbacks: {
      registerStarting(record) {
        const run = registerRun(db, {
          runtime: record.runtime,
          ...(record.working_directory === undefined ? {} : { workingDirectory: record.working_directory }),
          ...(record.session_id === undefined ? {} : { sessionId: record.session_id }),
          status: "STARTING",
          source: "SUPERVISOR",
          confidence: record.source_confidence ?? 1,
        });
        return { run_id: run.run_id };
      },
      attachProcess(runId, process) {
        attachedIdentity = { pid: process.pid, process_created_at: process.process_created_at, executable_path: process.executable_path };
        attachRegistryProcess(db, runId, {
          pid: process.pid,
          processCreatedAt: process.process_created_at,
          ppid: process.ppid,
          parentProcessCreatedAt: process.parent_process_created_at,
          executablePath: process.executable_path,
          role: process.role,
          source: process.source,
          confidence: process.confidence,
        });
      },
      recordEvent(runId, event) {
        recordRegistryEvent(db, {
          runId,
          eventType: event.event_type,
          timestamp: event.timestamp,
          source: event.source,
          confidence: event.confidence,
          exitCode: event.exit_code,
          ...(event.metadata === undefined ? {} : { metadata: event.metadata }),
          idempotencyKey: `supervisor:${runId}:${event.event_type}:${event.timestamp}`,
        });
      },
      finishRun(runId, outcome) {
        updateRunLifecycle(db, runId, {
          status: outcome.status,
          source: "SUPERVISOR",
          confidence: 1,
          timestamp: outcome.ended_at,
          endedAt: outcome.ended_at,
          exitCode: outcome.exit_code,
          failureConfirmed: outcome.status === "FAILED",
          missingProcessConfirmed: outcome.status === "INTERRUPTED",
          idempotencyKey: `supervisor:${runId}:finish:${outcome.status}:${outcome.ended_at}`,
          metadata: { reason: outcome.reason ?? null, exit_code_known: outcome.exit_code !== null },
        });
        if (attachedIdentity !== null) {
          markProcessExited(db, {
            pid: attachedIdentity.pid,
            processCreatedAt: attachedIdentity.process_created_at,
          }, { endedAt: outcome.ended_at, exitCode: outcome.exit_code });
        }
      },
    },
  });
}
