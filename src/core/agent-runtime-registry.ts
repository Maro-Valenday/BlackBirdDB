import { createHash, randomUUID } from "node:crypto";
import { relative, resolve, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactCredentials } from "./telemetry.ts";
import { withTransaction } from "./store.ts";

export const AGENT_RUN_STATUSES = [
  "STARTING", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED", "UNKNOWN", "ATTACHED", "STALE",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export const AGENT_PROCESS_ROLES = ["AGENT", "HOOK", "TOOL", "INFERENCE", "UNKNOWN"] as const;
export type AgentProcessRole = (typeof AGENT_PROCESS_ROLES)[number];

export const AGENT_RUN_EVENT_TYPES = [
  "RUN_REGISTERED", "PROCESS_ATTACHED", "PROCESS_SEEN", "PROCESS_EXITED", "PROCESS_MISSING",
  "SESSION_STARTED", "SESSION_ENDED", "RUN_COMPLETED", "RUN_FAILED", "RUN_INTERRUPTED",
  "RUN_RECONCILED", "TOOL_STARTED", "TOOL_COMPLETED", "TOOL_FAILED", "COMMAND_EXECUTED",
  "USER_PROMPT_SUBMIT", "FILE_READ", "FILE_CREATED", "FILE_MODIFIED", "FILE_DELETED", "FILE_RENAMED", "ERROR",
] as const;
export type AgentRunEventType = (typeof AGENT_RUN_EVENT_TYPES)[number];

export interface AgentRun {
  run_id: string;
  runtime: string;
  provider: string | null;
  model: string | null;
  pid: number | null;
  ppid: number | null;
  executable_path: string | null;
  process_created_at: string | null;
  started_at: string;
  ended_at: string | null;
  last_seen_at: string | null;
  exit_code: number | null;
  status: AgentRunStatus;
  working_directory: string | null;
  project_root: string | null;
  git_root: string | null;
  git_branch: string | null;
  git_worktree: string | null;
  session_id: string | null;
  source: string;
  source_confidence: number;
  created_at: string;
  updated_at: string;
}

export interface AgentProcess {
  process_key: string;
  pid: number;
  process_created_at: string;
  ppid: number | null;
  parent_process_created_at: string | null;
  executable_path: string | null;
  working_directory: string | null;
  last_seen_at: string;
  ended_at: string | null;
  exit_code: number | null;
  status: "RUNNING" | "EXITED" | "UNKNOWN" | "STALE";
  created_at: string;
  updated_at: string;
}

export interface AgentRunProcessLink {
  run_id: string;
  process_key: string;
  process_role: AgentProcessRole;
  source: string;
  confidence: number;
  created_at: string;
}

export type AgentRunProcessView = AgentProcess & Omit<AgentRunProcessLink, "created_at"> & { linked_at: string };

export type AgentRunWithProcesses = AgentRun & { processes: AgentRunProcessView[] };

export interface AgentRunEvent {
  event_id: string;
  run_id: string;
  event_type: AgentRunEventType;
  timestamp: string;
  source: string;
  confidence: number;
  tool_name: string | null;
  file_path: string | null;
  operation: string | null;
  exit_code: number | null;
  metadata: Record<string, unknown>;
  idempotency_key: string | null;
}

export interface RegisterAgentRunInput {
  runId?: string;
  runtime: string;
  provider?: string | null;
  model?: string | null;
  startedAt?: string;
  workingDirectory?: string | null;
  projectRoot?: string | null;
  gitRoot?: string | null;
  gitBranch?: string | null;
  gitWorktree?: string | null;
  sessionId?: string | null;
  visibility?: "PROJECT_SHARED" | "SESSION_PRIVATE";
  status?: "STARTING" | "RUNNING" | "ATTACHED" | "UNKNOWN";
  source: string;
  confidence: number;
  eventIdempotencyKey?: string;
}

export interface AttachAgentProcessInput {
  pid: number;
  processCreatedAt: string;
  ppid?: number | null;
  parentProcessCreatedAt?: string | null;
  executablePath?: string | null;
  workingDirectory?: string | null;
  role: AgentProcessRole;
  source: string;
  confidence: number;
  observedAt?: string;
  idempotencyKey?: string;
}

export interface RecordAgentRunEventInput {
  runId: string;
  eventType: AgentRunEventType;
  timestamp?: string;
  source: string;
  confidence: number;
  toolName?: string | null;
  filePath?: string | null;
  operation?: string | null;
  exitCode?: number | null;
  metadata?: Record<string, unknown>;
  eventId?: string;
  idempotencyKey?: string;
}

export interface UpdateAgentRunInput {
  status: AgentRunStatus;
  source: string;
  confidence: number;
  timestamp?: string;
  endedAt?: string | null;
  exitCode?: number | null;
  failureConfirmed?: boolean;
  missingProcessConfirmed?: boolean;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export type ProcessInspection =
  | { state: "ALIVE"; pid: number; processCreatedAt: string; observedAt?: string; executablePath?: string | null; ppid?: number | null; parentProcessCreatedAt?: string | null; workingDirectory?: string | null }
  | { state: "MISSING"; observedAt?: string }
  | { state: "IDENTITY_MISMATCH"; observedAt?: string; actualCreatedAt?: string | null }
  | { state: "UNKNOWN"; observedAt?: string; reason?: string };

export type AgentProcessInspector = (process: AgentProcess) => ProcessInspection;

const MAX_TEXT = 2_000;
const MAX_EVENTS = 500;
const SECRET_KEY = /(?:password|passwd|api.?key|secret|token|cookie|credential|private.?key|prompt|content|response|output|commandline|argv)/iu;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;

function cleanText(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const text = redactCredentials(value).replace(CONTROL_CHARS, " ").trim();
  return text === "" ? null : text.slice(0, max);
}

function normalizedConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`);
  return value;
}

function optionalInteger(value: number | null | undefined, name: string): number | null {
  return value === null || value === undefined ? null : positiveInteger(value, name);
}

function requiredText(value: string, name: string, max = 240): string {
  const text = cleanText(value, max);
  if (text === null) throw new TypeError(`${name} is required`);
  return text;
}

function sanitizeMetadataValue(value: unknown, depth: number, root?: string | null): unknown {
  if (depth > 5) return "[depth-limit]";
  if (typeof value === "string") return cleanText(value, 512) ?? "";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.slice(0, 24).map((item) => sanitizeMetadataValue(item, depth + 1, root));
  if (typeof value !== "object") return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 32)) {
    if (SECRET_KEY.test(key)) continue;
    const safeKey = cleanText(key, 80);
    const normalizedKey = key.replace(/[-_]/gu, "").toLowerCase();
    const isFilePath = ["path", "filepath", "oldpath", "newpath", "cwd", "workingdirectory"].includes(normalizedKey);
    const safeValue = isFilePath && typeof item === "string"
      ? filePathForStorage(item, root)
      : sanitizeMetadataValue(item, depth + 1, root);
    if (safeKey !== null && safeValue !== undefined) output[safeKey] = safeValue;
  }
  return output;
}

function safeMetadata(value: Record<string, unknown> | undefined, root?: string | null): string {
  const sanitized = sanitizeMetadataValue(value ?? {}, 0, root);
  return JSON.stringify(sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized : {});
}

function filePathForStorage(filePath: string | null | undefined, root: string | null | undefined): string | null {
  const value = cleanText(filePath, MAX_TEXT);
  if (value === null) return null;
  const looksAbsolute = isAbsolute(value) || /^[A-Za-z]:/u.test(value) || value.startsWith("\\\\");
  if (looksAbsolute) {
    if (typeof root !== "string" || root.trim() === "") return null;
    const rel = relative(resolve(root), resolve(value));
    if (rel === "" || rel === ".") return ".";
    if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return null;
    return rel.replace(/[\\/]+/gu, "/").slice(0, MAX_TEXT);
  }
  const normalized = value.replace(/[\\/]+/gu, "/").replace(/^\.\//u, "");
  if (normalized === "" || normalized.startsWith("../") || normalized === "..") return null;
  return normalized.slice(0, MAX_TEXT);
}

function row<T>(value: unknown): T {
  if (value === undefined) throw new Error("agent runtime registry row disappeared");
  return value as T;
}

function eventFromRow(value: unknown): AgentRunEvent {
  const source = row<Record<string, unknown>>(value);
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(source.metadata_json ?? "{}")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
  } catch { metadata = {}; }
  return {
    event_id: String(source.event_id), run_id: String(source.run_id), event_type: source.event_type as AgentRunEventType,
    timestamp: String(source.timestamp), source: String(source.source), confidence: Number(source.confidence),
    tool_name: source.tool_name === null ? null : String(source.tool_name),
    file_path: source.file_path === null ? null : String(source.file_path),
    operation: source.operation === null ? null : String(source.operation),
    exit_code: source.exit_code === null ? null : Number(source.exit_code), metadata,
    idempotency_key: source.idempotency_key === null ? null : String(source.idempotency_key),
  };
}

function requireRegistry(db: DatabaseSync): void {
  for (const table of ["agent_runs", "agent_processes", "agent_run_processes", "agent_run_events"]) {
    const found = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (found === undefined) throw new Error(`agent runtime registry schema is unavailable: ${table}`);
  }
}

function addEvent(db: DatabaseSync, input: RecordAgentRunEventInput, root?: string | null): AgentRunEvent {
  if (!(AGENT_RUN_EVENT_TYPES as readonly string[]).includes(input.eventType)) throw new TypeError("eventType is invalid");
  const runId = requiredText(input.runId, "runId");
  const timestamp = cleanText(input.timestamp, 80) ?? new Date().toISOString();
  const eventId = requiredText(input.eventId ?? `are_${randomUUID()}`, "eventId");
  const idempotencyKey = cleanText(input.idempotencyKey, 300);
  const scopedIdempotencyKey = idempotencyKey === null ? null : `${runId}:${idempotencyKey}`.slice(0, 400);
  const source = requiredText(input.source, "source");
  const confidence = normalizedConfidence(input.confidence);
  const toolName = cleanText(input.toolName, 240);
  const filePath = filePathForStorage(input.filePath, root);
  const operation = cleanText(input.operation, 120);
  const exitCode = input.exitCode === null || input.exitCode === undefined ? null : Math.trunc(input.exitCode);
  if (exitCode !== null && !Number.isFinite(input.exitCode)) throw new TypeError("exitCode must be finite");
  const metadata = safeMetadata(input.metadata, root);
  if (scopedIdempotencyKey !== null) {
    const existing = db.prepare("SELECT * FROM agent_run_events WHERE idempotency_key=?").get(scopedIdempotencyKey);
    if (existing !== undefined) return eventFromRow(existing);
  }
  db.prepare(`INSERT INTO agent_run_events
    (event_id,run_id,event_type,timestamp,source,confidence,tool_name,file_path,operation,exit_code,metadata_json,idempotency_key)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(eventId, runId, input.eventType, timestamp, source, confidence, toolName, filePath, operation, exitCode, metadata, scopedIdempotencyKey);
  db.prepare("UPDATE agent_runs SET last_seen_at=?, updated_at=? WHERE run_id=?").run(timestamp, timestamp, runId);
  return eventFromRow(db.prepare("SELECT * FROM agent_run_events WHERE event_id=?").get(eventId));
}

export function registerRun(db: DatabaseSync, input: RegisterAgentRunInput): AgentRun {
  requireRegistry(db);
  const runtime = requiredText(input.runtime, "runtime");
  const sessionId = cleanText(input.sessionId, 256);
  const source = requiredText(input.source, "source");
  const confidence = normalizedConfidence(input.confidence);
  const now = new Date().toISOString();
  const startedAt = cleanText(input.startedAt, 80) ?? now;
  return withTransaction(db, () => {
    let existing: Record<string, unknown> | undefined;
    if (input.runId !== undefined) {
      existing = db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(requiredText(input.runId, "runId")) as Record<string, unknown> | undefined;
    } else if (sessionId !== null) {
      existing = db.prepare("SELECT * FROM agent_runs WHERE runtime=? AND session_id=? ORDER BY created_at LIMIT 1").get(runtime, sessionId) as Record<string, unknown> | undefined;
    }
    if (existing !== undefined) {
      const run = row<AgentRun>(existing);
      db.prepare(`UPDATE agent_runs SET
        provider=COALESCE(provider,?), model=COALESCE(model,?), working_directory=COALESCE(working_directory,?),
        project_root=COALESCE(project_root,?), git_root=COALESCE(git_root,?), git_branch=COALESCE(git_branch,?),
        git_worktree=COALESCE(git_worktree,?), source_confidence=MAX(source_confidence,?), updated_at=?
        WHERE run_id=?`)
        .run(cleanText(input.provider, 240), cleanText(input.model, 240), cleanText(input.workingDirectory, MAX_TEXT),
          cleanText(input.projectRoot, MAX_TEXT), cleanText(input.gitRoot, MAX_TEXT), cleanText(input.gitBranch, 240),
          cleanText(input.gitWorktree, MAX_TEXT), confidence, now, run.run_id);
      addEvent(db, {
        runId: run.run_id, eventType: input.status === "RUNNING" ? "SESSION_STARTED" : "RUN_REGISTERED",
        timestamp: startedAt, source, confidence,
        idempotencyKey: input.visibility === "SESSION_PRIVATE"
          ? `${input.eventIdempotencyKey ?? `register:${run.run_id}:${startedAt}`}:private`
          : input.eventIdempotencyKey ?? `register:${run.run_id}:${startedAt}`,
        metadata: input.visibility === undefined ? undefined : { visibility: input.visibility },
      });
      return row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(run.run_id));
    }

    const runId = requiredText(input.runId ?? `run_${randomUUID()}`, "runId");
    const status = input.status ?? "STARTING";
    if (!(["STARTING", "RUNNING", "ATTACHED", "UNKNOWN"] as string[]).includes(status)) throw new TypeError("initial status is invalid");
    const workingDirectory = cleanText(input.workingDirectory, MAX_TEXT);
    const projectRoot = cleanText(input.projectRoot, MAX_TEXT);
    const gitRoot = cleanText(input.gitRoot, MAX_TEXT);
    const gitWorktree = cleanText(input.gitWorktree, MAX_TEXT);
    db.prepare(`INSERT INTO agent_runs
      (run_id,runtime,provider,model,pid,ppid,executable_path,process_created_at,started_at,ended_at,last_seen_at,exit_code,status,
       working_directory,project_root,git_root,git_branch,git_worktree,session_id,source,source_confidence,created_at,updated_at)
      VALUES(?,?,?,?,NULL,NULL,NULL,NULL,?,NULL,?,NULL,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(runId, runtime, cleanText(input.provider, 240), cleanText(input.model, 240), startedAt, startedAt, status,
        workingDirectory, projectRoot, gitRoot, cleanText(input.gitBranch, 240), gitWorktree, sessionId, source, confidence, now, now);
    addEvent(db, {
      runId, eventType: status === "RUNNING" ? "SESSION_STARTED" : "RUN_REGISTERED", timestamp: startedAt,
      source, confidence,
      idempotencyKey: input.visibility === "SESSION_PRIVATE"
        ? `${input.eventIdempotencyKey ?? `register:${runId}:${startedAt}`}:private`
        : input.eventIdempotencyKey ?? `register:${runId}:${startedAt}`,
      metadata: input.visibility === undefined ? undefined : { visibility: input.visibility },
    });
    return row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(runId));
  });
}

function processKey(pid: number, createdAt: string): string {
  return `proc_${createHash("sha256").update(`${pid}\0${createdAt}`).digest("hex").slice(0, 40)}`;
}

export function attachProcess(db: DatabaseSync, runIdValue: string, input: AttachAgentProcessInput): AgentProcess {
  requireRegistry(db);
  const runId = requiredText(runIdValue, "runId");
  const pid = positiveInteger(input.pid, "pid");
  if (pid === 0) throw new TypeError("pid must be positive");
  const processCreatedAt = requiredText(input.processCreatedAt, "processCreatedAt", 80);
  const role = requiredText(input.role, "role", 32) as AgentProcessRole;
  if (!(AGENT_PROCESS_ROLES as readonly string[]).includes(role)) throw new TypeError("role is invalid");
  const source = requiredText(input.source, "source");
  const confidence = normalizedConfidence(input.confidence);
  const now = cleanText(input.observedAt, 80) ?? new Date().toISOString();
  const key = processKey(pid, processCreatedAt);
  return withTransaction(db, () => {
    const run = row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(runId));
    if (["COMPLETED", "FAILED", "INTERRUPTED"].includes(run.status)) throw new Error("cannot attach a process to a terminal run");
    db.prepare(`INSERT INTO agent_processes
      (process_key,pid,process_created_at,ppid,parent_process_created_at,executable_path,working_directory,last_seen_at,ended_at,exit_code,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,NULL,NULL,'RUNNING',?,?)
      ON CONFLICT(pid,process_created_at) DO UPDATE SET
        ppid=COALESCE(excluded.ppid,agent_processes.ppid),
        parent_process_created_at=CASE
          WHEN excluded.ppid IS NOT NULL AND excluded.ppid IS NOT agent_processes.ppid THEN excluded.parent_process_created_at
          ELSE COALESCE(excluded.parent_process_created_at,agent_processes.parent_process_created_at)
        END,
        executable_path=COALESCE(excluded.executable_path,agent_processes.executable_path),
        working_directory=COALESCE(excluded.working_directory,agent_processes.working_directory),
        last_seen_at=excluded.last_seen_at, status='RUNNING', updated_at=excluded.updated_at`)
      .run(key, pid, processCreatedAt, optionalInteger(input.ppid, "ppid"), cleanText(input.parentProcessCreatedAt, 80),
        cleanText(input.executablePath), cleanText(input.workingDirectory), now, now, now);
    const persisted = row<AgentProcess>(db.prepare("SELECT * FROM agent_processes WHERE pid=? AND process_created_at=?").get(pid, processCreatedAt));
    db.prepare(`INSERT INTO agent_run_processes(run_id,process_key,process_role,source,confidence,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,process_key,process_role) DO UPDATE SET
      source=excluded.source, confidence=excluded.confidence`)
      .run(runId, persisted.process_key, role, source, confidence, now);
    if (role === "AGENT") {
      db.prepare(`UPDATE agent_runs SET pid=?,ppid=?,executable_path=?,process_created_at=?,
        working_directory=COALESCE(working_directory,?),last_seen_at=?,
        status=CASE WHEN status='ATTACHED' THEN 'ATTACHED' ELSE 'RUNNING' END,updated_at=? WHERE run_id=?`)
        .run(pid, persisted.ppid, persisted.executable_path, processCreatedAt, persisted.working_directory, now, now, runId);
    }
    addEvent(db, {
      runId, eventType: "PROCESS_ATTACHED", timestamp: now, source, confidence,
      idempotencyKey: input.idempotencyKey ?? `process-attached:${runId}:${key}:${role}`,
      metadata: { pid, process_created_at: processCreatedAt, role, ppid: persisted.ppid, executable_path: persisted.executable_path },
    }, run.working_directory);
    return persisted;
  });
}

/** Record a confirmed process exit without changing the logical run it serves. */
export function markProcessExited(
  db: DatabaseSync,
  identity: { pid: number; processCreatedAt: string },
  result: { endedAt?: string; exitCode?: number | null } = {},
): boolean {
  requireRegistry(db);
  const pid = positiveInteger(identity.pid, "pid");
  if (pid === 0) throw new TypeError("pid must be positive");
  const processCreatedAt = requiredText(identity.processCreatedAt, "processCreatedAt", 80);
  const endedAt = cleanText(result.endedAt, 80) ?? new Date().toISOString();
  const exitCode = optionalInteger(result.exitCode, "exitCode");
  return withTransaction(db, () => {
    const update = db.prepare(`UPDATE agent_processes SET status='EXITED',ended_at=?,exit_code=?,updated_at=?
      WHERE pid=? AND process_created_at=? AND ended_at IS NULL`)
      .run(endedAt, exitCode, endedAt, pid, processCreatedAt);
    return Number(update.changes) > 0;
  });
}

export function recordEvent(db: DatabaseSync, input: RecordAgentRunEventInput): AgentRunEvent {
  requireRegistry(db);
  return withTransaction(db, () => {
    const run = row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(requiredText(input.runId, "runId")));
    return addEvent(db, input, run.working_directory ?? run.project_root);
  });
}

export function updateRunLifecycle(db: DatabaseSync, runIdValue: string, input: UpdateAgentRunInput): AgentRun {
  requireRegistry(db);
  const runId = requiredText(runIdValue, "runId");
  if (!(AGENT_RUN_STATUSES as readonly string[]).includes(input.status)) throw new TypeError("status is invalid");
  const timestamp = cleanText(input.timestamp, 80) ?? new Date().toISOString();
  const source = requiredText(input.source, "source");
  const confidence = normalizedConfidence(input.confidence);
  const exitCode = optionalInteger(input.exitCode, "exitCode");
  if (input.status === "FAILED" && !(input.failureConfirmed === true || (exitCode !== null && exitCode !== 0))) {
    throw new Error("FAILED requires a confirmed runtime failure or non-zero exit code");
  }
  if (input.status === "INTERRUPTED" && input.missingProcessConfirmed !== true) {
    throw new Error("INTERRUPTED requires confirmed process absence");
  }
  if (input.status === "COMPLETED" && exitCode !== null && exitCode !== 0) {
    throw new Error("COMPLETED cannot carry a non-zero exit code");
  }
  return withTransaction(db, () => {
    const current = row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(runId));
    const terminal = ["COMPLETED", "FAILED", "INTERRUPTED"].includes(current.status);
    if (terminal && current.status !== input.status) return current;
    const endedAt = ["COMPLETED", "FAILED", "INTERRUPTED"].includes(input.status)
      ? timestamp
      : input.endedAt === undefined ? current.ended_at : cleanText(input.endedAt, 80);
    db.prepare(`UPDATE agent_runs SET status=?,ended_at=?,exit_code=?,last_seen_at=?,updated_at=? WHERE run_id=?`)
      .run(input.status, endedAt, exitCode, timestamp, timestamp, runId);
    const eventType: AgentRunEventType = input.status === "COMPLETED" ? "RUN_COMPLETED"
      : input.status === "FAILED" ? "RUN_FAILED" : input.status === "INTERRUPTED" ? "RUN_INTERRUPTED"
        : input.endedAt !== undefined ? "SESSION_ENDED" : "RUN_RECONCILED";
    addEvent(db, {
      runId, eventType, timestamp, source, confidence, exitCode,
      idempotencyKey: input.idempotencyKey ?? `lifecycle:${runId}:${input.status}:${timestamp}`,
      metadata: input.metadata,
    });
    return row<AgentRun>(db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(runId));
  });
}

export function completeRun(db: DatabaseSync, runId: string, input: Omit<UpdateAgentRunInput, "status">): AgentRun {
  return updateRunLifecycle(db, runId, { ...input, status: "COMPLETED" });
}

export function getRun(db: DatabaseSync, runId: string): AgentRunWithProcesses | null {
  requireRegistry(db);
  const found = db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(requiredText(runId, "runId")) as AgentRun | undefined;
  if (found === undefined) return null;
  const processes = db.prepare(`SELECT p.*, l.run_id, l.process_role, l.source AS link_source,
    l.confidence, l.created_at AS linked_at FROM agent_processes p JOIN agent_run_processes l USING(process_key)
    WHERE l.run_id=? ORDER BY l.created_at, p.process_key`).all(found.run_id) as Array<Record<string, unknown>>;
  return {
    ...found,
    processes: processes.map((p) => ({
      process_key: String(p.process_key), pid: Number(p.pid), process_created_at: String(p.process_created_at),
      ppid: p.ppid === null ? null : Number(p.ppid),
      parent_process_created_at: p.parent_process_created_at === null ? null : String(p.parent_process_created_at),
      executable_path: p.executable_path === null ? null : String(p.executable_path),
      working_directory: p.working_directory === null ? null : String(p.working_directory), last_seen_at: String(p.last_seen_at),
      ended_at: p.ended_at === null ? null : String(p.ended_at), exit_code: p.exit_code === null ? null : Number(p.exit_code),
      status: p.status as AgentProcess["status"], created_at: String(p.created_at), updated_at: String(p.updated_at),
      run_id: String(p.run_id), process_role: p.process_role as AgentProcessRole,
      source: String(p.link_source), confidence: Number(p.confidence), linked_at: String(p.linked_at),
    })) as AgentRunProcessView[],
  };
}

export function listRuns(db: DatabaseSync, options: { status?: AgentRunStatus; limit?: number } = {}): AgentRun[] {
  requireRegistry(db);
  const limit = Math.max(1, Math.min(MAX_EVENTS, Math.trunc(options.limit ?? 100)));
  if (options.status !== undefined && !(AGENT_RUN_STATUSES as readonly string[]).includes(options.status)) throw new TypeError("status is invalid");
  const rows = options.status === undefined
    ? db.prepare("SELECT * FROM agent_runs ORDER BY started_at DESC, run_id LIMIT ?").all(limit)
    : db.prepare("SELECT * FROM agent_runs WHERE status=? ORDER BY started_at DESC, run_id LIMIT ?").all(options.status, limit);
  return rows as unknown as AgentRun[];
}

export function listPrivateAgentRunIds(db: DatabaseSync, runIds?: readonly string[]): Set<string> {
  requireRegistry(db);
  if (runIds !== undefined && runIds.length === 0) return new Set();
  const privateRunIds = new Set<string>();
  const queryBatch = (ids?: readonly string[]): void => {
    const filter = ids === undefined ? "" : ` AND run_id IN (${ids.map(() => "?").join(",")})`;
    const rows = db.prepare(`SELECT run_id,metadata_json FROM agent_run_events
      WHERE event_type IN ('RUN_REGISTERED','SESSION_STARTED')${filter}`).all(...(ids ?? [])) as Array<Record<string, unknown>>;
    for (const row of rows) {
      try {
        const metadata = JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>;
        if (metadata.visibility === "SESSION_PRIVATE") privateRunIds.add(String(row.run_id));
      } catch {
        privateRunIds.add(String(row.run_id));
      }
    }
  };
  if (runIds === undefined) queryBatch();
  else {
    const ids = [...new Set(runIds.map((id) => requiredText(id, "runId")))];
    for (let index = 0; index < ids.length; index += 900) queryBatch(ids.slice(index, index + 900));
  }
  return privateRunIds;
}

export function listProcesses(db: DatabaseSync, options: { runId?: string; status?: AgentProcess["status"]; limit?: number } = {}): Array<AgentProcess & {
  run_id: string; process_role: AgentProcessRole; source: string; confidence: number; linked_at: string;
}> {
  requireRegistry(db);
  const limit = Math.max(1, Math.min(MAX_EVENTS, Math.trunc(options.limit ?? 100)));
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (options.runId !== undefined) { clauses.push("l.run_id=?"); values.push(requiredText(options.runId, "runId")); }
  if (options.status !== undefined) {
    if (!(options.status === "RUNNING" || options.status === "EXITED" || options.status === "UNKNOWN" || options.status === "STALE")) throw new TypeError("process status is invalid");
    clauses.push("p.status=?"); values.push(options.status);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`SELECT p.*,l.run_id,l.process_role,l.source,l.confidence,l.created_at AS linked_at
    FROM agent_processes p JOIN agent_run_processes l USING(process_key) ${where}
    ORDER BY p.last_seen_at DESC,p.pid,l.run_id LIMIT ?`).all(...values, limit) as Array<Record<string, unknown>>;
  return rows.map((p) => ({
    process_key: String(p.process_key), pid: Number(p.pid), process_created_at: String(p.process_created_at),
    ppid: p.ppid === null ? null : Number(p.ppid),
    parent_process_created_at: p.parent_process_created_at === null ? null : String(p.parent_process_created_at),
    executable_path: p.executable_path === null ? null : String(p.executable_path),
    working_directory: p.working_directory === null ? null : String(p.working_directory), last_seen_at: String(p.last_seen_at),
    ended_at: p.ended_at === null ? null : String(p.ended_at), exit_code: p.exit_code === null ? null : Number(p.exit_code),
    status: p.status as AgentProcess["status"], created_at: String(p.created_at), updated_at: String(p.updated_at),
    run_id: String(p.run_id), process_role: p.process_role as AgentProcessRole, source: String(p.source),
    confidence: Number(p.confidence), linked_at: String(p.linked_at),
  }));
}

export function listEvents(db: DatabaseSync, runId: string, limit = 100): AgentRunEvent[] {
  requireRegistry(db);
  const safeLimit = Math.max(1, Math.min(MAX_EVENTS, Math.trunc(limit)));
  return (db.prepare("SELECT * FROM agent_run_events WHERE run_id=? ORDER BY timestamp,event_id LIMIT ?").all(requiredText(runId, "runId"), safeLimit) as unknown[]).map(eventFromRow);
}

export function listActivity(db: DatabaseSync, runId: string, limit = 100): AgentRunEvent[] {
  return listEvents(db, runId, limit).filter((item) => item.event_type.startsWith("FILE_") || item.event_type.startsWith("TOOL_")
    || item.event_type === "COMMAND_EXECUTED" || item.event_type === "ERROR");
}

type ParentIdentityCheck = "MATCH" | "MISMATCH" | "UNKNOWN";

function checkParentIdentity(process: AgentProcess, observation: Extract<ProcessInspection, { state: "ALIVE" }>): ParentIdentityCheck {
  if (process.ppid === null && process.parent_process_created_at === null) return "MATCH";
  if (process.ppid === null || observation.ppid === null || observation.ppid === undefined) return "UNKNOWN";
  if (observation.ppid !== process.ppid) return "MISMATCH";
  if (process.parent_process_created_at === null) return "UNKNOWN";
  if (observation.parentProcessCreatedAt === null || observation.parentProcessCreatedAt === undefined) return "UNKNOWN";
  return observation.parentProcessCreatedAt === process.parent_process_created_at ? "MATCH" : "MISMATCH";
}

export function reconcileRuns(db: DatabaseSync, inspect: AgentProcessInspector, options: { now?: string; limit?: number } = {}): {
  checked: number; running: number; interrupted: number; unknown: number; stale: number;
} {
  requireRegistry(db);
  const now = cleanText(options.now, 80) ?? new Date().toISOString();
  const limit = Math.max(1, Math.min(MAX_EVENTS, Math.trunc(options.limit ?? 100)));
  const candidates = db.prepare("SELECT * FROM agent_runs WHERE ended_at IS NULL AND status IN ('STARTING','RUNNING','ATTACHED','STALE','UNKNOWN') ORDER BY started_at LIMIT ?").all(limit) as AgentRun[];
  const result = { checked: 0, running: 0, interrupted: 0, unknown: 0, stale: 0 };
  for (const run of candidates) {
    const primaryRole = ["OLLAMA", "LLAMA_SERVER"].includes(run.runtime.toUpperCase()) ? "INFERENCE" : "AGENT";
    const linked = db.prepare(`SELECT p.*,l.process_role FROM agent_processes p JOIN agent_run_processes l USING(process_key)
      WHERE l.run_id=? ORDER BY p.process_created_at`).all(run.run_id) as Array<AgentProcess & { process_role: AgentProcessRole }>;
    const processes = linked.filter((process) => process.process_role === primaryRole);
    for (const process of linked.filter((item) => item.process_role !== primaryRole && item.ended_at === null)) {
      result.checked += 1;
      let observation: ProcessInspection;
      try { observation = inspect(process); } catch (error) {
        observation = { state: "UNKNOWN", observedAt: now, reason: error instanceof Error ? error.name : "INSPECTOR_ERROR" };
      }
      const at = cleanText(observation.observedAt, 80) ?? now;
      if (observation.state === "ALIVE") {
        const sameIdentity = observation.pid === process.pid && observation.processCreatedAt === process.process_created_at;
        const sameExecutable = process.executable_path === null || observation.executablePath == null
          || process.executable_path.toLowerCase() === observation.executablePath.toLowerCase();
        const parentIdentity = checkParentIdentity(process, observation);
        if (sameIdentity && sameExecutable && parentIdentity === "MATCH") {
          db.prepare(`UPDATE agent_processes SET status='RUNNING',last_seen_at=?,ppid=COALESCE(?,ppid),
            parent_process_created_at=CASE
              WHEN ? IS NOT NULL AND ? IS NOT ppid THEN ?
              ELSE COALESCE(?,parent_process_created_at)
            END,
            executable_path=COALESCE(?,executable_path),working_directory=COALESCE(?,working_directory),updated_at=? WHERE process_key=?`)
            .run(at, optionalInteger(observation.ppid, "ppid"), optionalInteger(observation.ppid, "ppid"),
              optionalInteger(observation.ppid, "ppid"), cleanText(observation.parentProcessCreatedAt, 80),
              cleanText(observation.parentProcessCreatedAt, 80), cleanText(observation.executablePath),
              cleanText(observation.workingDirectory), at, process.process_key);
          continue;
        }
        if (sameIdentity && sameExecutable && parentIdentity !== "MATCH") {
          db.prepare("UPDATE agent_processes SET status='STALE',updated_at=? WHERE process_key=? AND ended_at IS NULL")
            .run(at, process.process_key);
          continue;
        }
      } else if (observation.state === "UNKNOWN") {
        db.prepare("UPDATE agent_processes SET status='STALE',updated_at=? WHERE process_key=? AND ended_at IS NULL")
          .run(at, process.process_key);
        continue;
      }
      db.prepare("UPDATE agent_processes SET status='UNKNOWN',ended_at=?,updated_at=? WHERE process_key=? AND ended_at IS NULL")
        .run(at, at, process.process_key);
      addEvent(db, {
        runId: run.run_id, eventType: "PROCESS_MISSING", timestamp: at, source: "RECONCILIATION", confidence: 0.8,
        idempotencyKey: `process-missing:${run.run_id}:${process.process_key}:${process.process_created_at}`,
        metadata: { process_role: process.process_role, identity_mismatch: observation.state === "IDENTITY_MISMATCH" || observation.state === "ALIVE" },
      }, run.working_directory);
    }
    if (processes.length === 0) {
      result.unknown += 1;
      if (run.status !== "UNKNOWN") updateRunLifecycle(db, run.run_id, {
        status: "UNKNOWN", source: "RECONCILIATION", confidence: 0.25, timestamp: now,
        idempotencyKey: `reconcile:${run.run_id}:no-agent-process:${now}`, metadata: { reason: "AGENT_PROCESS_IDENTITY_UNAVAILABLE" },
      });
      continue;
    }
    let alive = false;
    let unknown = false;
    let missing = false;
    for (const process of processes) {
      result.checked += 1;
      let observation: ProcessInspection;
      try { observation = inspect(process); } catch (error) {
        observation = { state: "UNKNOWN", observedAt: now, reason: error instanceof Error ? error.name : "INSPECTOR_ERROR" };
      }
      if (observation.state === "ALIVE") {
        const sameIdentity = observation.pid === process.pid && observation.processCreatedAt === process.process_created_at;
        const sameExecutable = process.executable_path === null || observation.executablePath == null
          || process.executable_path.toLowerCase() === observation.executablePath.toLowerCase();
        const parentIdentity = checkParentIdentity(process, observation);
        if (!sameIdentity || !sameExecutable) {
          missing = true;
          const at = cleanText(observation.observedAt, 80) ?? now;
          db.prepare("UPDATE agent_processes SET status='UNKNOWN',ended_at=?,updated_at=? WHERE process_key=? AND ended_at IS NULL")
            .run(at, at, process.process_key);
          addEvent(db, {
            runId: run.run_id, eventType: "PROCESS_MISSING", timestamp: at, source: "RECONCILIATION", confidence: 0.8,
            idempotencyKey: `process-missing:${run.run_id}:${process.process_key}:${process.process_created_at}`,
            metadata: { identity_mismatch: true, executable_mismatch: !sameExecutable },
          }, run.working_directory);
          continue;
        }
        if (parentIdentity !== "MATCH") {
          unknown = true;
          const at = cleanText(observation.observedAt, 80) ?? now;
          db.prepare("UPDATE agent_processes SET status='STALE',updated_at=? WHERE process_key=? AND ended_at IS NULL")
            .run(at, process.process_key);
          continue;
        }
        alive = true;
        const at = cleanText(observation.observedAt, 80) ?? now;
        db.prepare(`UPDATE agent_processes SET status='RUNNING',last_seen_at=?,ppid=COALESCE(?,ppid),
          parent_process_created_at=CASE
            WHEN ? IS NOT NULL AND ? IS NOT ppid THEN ?
            ELSE COALESCE(?,parent_process_created_at)
          END,
          executable_path=COALESCE(?,executable_path),working_directory=COALESCE(?,working_directory),updated_at=? WHERE process_key=?`)
          .run(at, optionalInteger(observation.ppid, "ppid"), optionalInteger(observation.ppid, "ppid"),
            optionalInteger(observation.ppid, "ppid"), cleanText(observation.parentProcessCreatedAt, 80),
            cleanText(observation.parentProcessCreatedAt, 80), cleanText(observation.executablePath),
            cleanText(observation.workingDirectory), at, process.process_key);
      } else if (observation.state === "MISSING" || observation.state === "IDENTITY_MISMATCH") {
        missing = true;
        const at = cleanText(observation.observedAt, 80) ?? now;
        db.prepare("UPDATE agent_processes SET status='UNKNOWN',ended_at=?,updated_at=? WHERE process_key=? AND ended_at IS NULL")
          .run(at, at, process.process_key);
        addEvent(db, {
          runId: run.run_id, eventType: "PROCESS_MISSING", timestamp: at, source: "RECONCILIATION", confidence: 0.8,
          idempotencyKey: `process-missing:${run.run_id}:${process.process_key}:${process.process_created_at}`,
          metadata: { identity_mismatch: observation.state === "IDENTITY_MISMATCH", actual_created_at: observation.state === "IDENTITY_MISMATCH" ? observation.actualCreatedAt ?? null : null },
        }, run.working_directory);
      } else {
        unknown = true;
        const at = cleanText(observation.observedAt, 80) ?? now;
        db.prepare("UPDATE agent_processes SET status='STALE',updated_at=? WHERE process_key=?")
          .run(at, process.process_key);
      }
    }
    if (alive) {
      result.running += 1;
      updateRunLifecycle(db, run.run_id, {
        status: "RUNNING", source: "RECONCILIATION", confidence: 0.9, timestamp: now,
        idempotencyKey: `reconcile:${run.run_id}:alive:${primaryRole}:${processes.map((process) => process.process_key).sort().join(",")}`,
        metadata: { process_identity_verified: true, process_role: primaryRole },
      });
    } else if (missing && !unknown) {
      result.interrupted += 1;
      updateRunLifecycle(db, run.run_id, {
        status: "INTERRUPTED", source: "RECONCILIATION", confidence: 0.8, timestamp: now,
        missingProcessConfirmed: true, idempotencyKey: `reconcile:${run.run_id}:missing:${now}`,
        metadata: { exit_code_known: false },
      });
    } else {
      result.unknown += 1;
      result.stale += 1;
      updateRunLifecycle(db, run.run_id, {
        status: "STALE", source: "RECONCILIATION", confidence: 0.25, timestamp: now,
        idempotencyKey: `reconcile:${run.run_id}:unknown:${now}`, metadata: { reason: "PROCESS_IDENTITY_NOT_RESOLVED" },
      });
    }
  }
  return result;
}
