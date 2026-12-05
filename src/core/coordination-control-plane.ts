import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, normalize, relative as relativePath, resolve } from "node:path";

import { ensureCoordinationControlPlaneSchema } from "./coordination-schema.ts";
import { fail, withTransaction } from "./store.ts";

export { ensureCoordinationControlPlaneSchema } from "./coordination-schema.ts";

export const SESSION_STATUSES = ["ACTIVE", "BLOCKED", "COMPLETED", "FAILED", "STALE"] as const;
export type CoordinationSessionStatus = (typeof SESSION_STATUSES)[number];
export const TASK_STATUSES = ["ACTIVE", "BLOCKED", "COMPLETED", "FAILED"] as const;
export type CoordinationTaskStatus = (typeof TASK_STATUSES)[number];

export const COORDINATION_EVENT_TYPES = [
  "SESSION_REGISTERED",
  "SESSION_HEARTBEAT",
  "SESSION_STATUS_CHANGED",
  "TASK_CREATED",
  "TASK_UPDATED",
  "TASK_COMPLETED",
  "TASK_BLOCKED",
  "TASK_FAILED",
  "SESSION_FINISHED",
  "SESSION_STALE",
  "COORDINATION_WARNING",
] as const;
export type CoordinationEventType = (typeof COORDINATION_EVENT_TYPES)[number];

export const EVIDENCE_CLASSIFICATIONS = [
  "AGENT_CLAIM",
  "OBSERVED",
  "TEST_RESULT",
  "INDEPENDENT_VERIFICATION",
  "SYSTEM_DERIVED",
] as const;
export type EvidenceClassification = (typeof EVIDENCE_CLASSIFICATIONS)[number];

export interface CoordinationProjectIdentity {
  project_id: string;
  declared_project: string;
  canonical_project_root: string;
  repository_identity: string | null;
}

export interface CoordinationSessionInput {
  session_id: string;
  declared_task?: string;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
  idempotency_key?: string;
}

export interface CoordinationSessionPatch {
  status?: "ACTIVE" | "BLOCKED";
  blockers?: string[];
  declared_task?: string;
  current_task_id?: string | null;
  idempotency_key?: string;
}

export interface CoordinationTaskInput {
  title: string;
  description?: string;
  status?: CoordinationTaskStatus;
  dependencies?: string[];
  affected_components?: string[];
  declared_file_scope?: string[];
  idempotency_key?: string;
}

export interface CoordinationTaskPatch {
  title?: string;
  description?: string;
  status?: CoordinationTaskStatus;
  dependencies?: string[];
  affected_components?: string[];
  declared_file_scope?: string[];
  idempotency_key?: string;
}

export interface CoordinationEventOptions {
  after_cursor?: number;
  project_id?: string;
  canonical_project_root?: string;
  limit?: number;
  now?: Date | number;
}

export interface CoordinationWarningInput {
  message: string;
  task_id?: string;
  idempotency_key?: string;
  details?: Record<string, unknown>;
}

export interface CoordinationSnapshotOptions extends CoordinationEventOptions {
  max_bytes?: number;
}

const MAX_PAYLOAD_CHARS = 16_384;
const MAX_METADATA_CHARS = 8_192;
const MAX_LIST_ITEMS = 64;
const MAX_LIST_CHARS = 512;
const MAX_LIST_JSON_CHARS = 16_000;
const MAX_PAGE_SIZE = 200;
const DEFAULT_TTL_MS = 60_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 86_400_000;

type Row = Record<string, unknown>;
type Clock = Date | number | undefined;

function failInput(field: string, message = "is invalid"): never {
  return fail("COORDINATION_INVALID_INPUT", `${field} ${message}`, { field });
}

function requiredText(value: unknown, field: string, max = 2_000): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || value.includes("\0")) {
    return failInput(field);
  }
  return value.trim();
}

function optionalText(value: unknown, field: string, max = 2_000): string | undefined {
  return value === undefined ? undefined : requiredText(value, field, max);
}

function stringList(value: unknown, field: string, options: { maxItems?: number; maxChars?: number; paths?: boolean } = {}): string[] {
  if (value === undefined) return [];
  const maxItems = options.maxItems ?? MAX_LIST_ITEMS;
  const maxChars = options.maxChars ?? MAX_LIST_CHARS;
  if (!Array.isArray(value) || value.length > maxItems) return failInput(field);
  const normalized = [...new Set(value.map((entry, index) => {
    const item = requiredText(entry, `${field}[${index}]`, maxChars);
    if (options.paths && (isAbsolute(item) || /^[a-z]:/iu.test(item) || normalize(item).split(/[\\/]/u).includes(".."))) {
      fail("COORDINATION_INVALID_FILE_SCOPE", "file scope paths must be relative and cannot escape the project root", { field });
    }
    return options.paths ? item.replace(/\\/gu, "/") : item;
  }))].sort();
  if (JSON.stringify(normalized).length > MAX_LIST_JSON_CHARS) {
    return failInput(field, `must serialize to at most ${MAX_LIST_JSON_CHARS} characters`);
  }
  return normalized;
}

function nowMs(clock?: Clock): number {
  const value = clock instanceof Date ? clock.getTime() : clock ?? Date.now();
  if (!Number.isFinite(value)) return failInput("now");
  return value;
}

function iso(value?: number): string {
  return new Date(value ?? Date.now()).toISOString();
}

function ttl(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TTL_MS;
  if (!Number.isInteger(value) || value < MIN_TTL_MS || value > MAX_TTL_MS) return failInput("ttl_ms", `must be an integer from ${MIN_TTL_MS} to ${MAX_TTL_MS}`);
  return value;
}

function jsonValue(value: unknown, field: string, max = MAX_PAYLOAD_CHARS): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    return failInput(field, "must be JSON serializable");
  }
  if (serialized.length > max
    || /["']?(?:api[_-]?key|access[_-]?token|password|authorization|client[_-]?secret|private[_-]?key|bearer|token|secret|credential|credentials|cookie|session[_-]?token|refresh[_-]?token)["']?\s*[:=]/iu.test(serialized)
    || /["']?(?:prompt|user_prompt|full_prompt|transcript|conversation|messages|tool_response|tool_output|full_response|private_content|file_content|source_content)["']?\s*:/iu.test(serialized)
    || /(?:full|conversation)\s+transcript|\b(?:system|user|assistant)\s*:\s|\btool\s+response\s*:/iu.test(serialized)
    || /https?:\/\//iu.test(serialized)) {
    return fail("COORDINATION_PAYLOAD_REJECTED", `${field} exceeds its bound or appears to contain a secret`, { field, max_chars: max });
  }
  return serialized;
}

function parseJson(value: unknown, fallback: unknown = {}): unknown {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as unknown; } catch { return fallback; }
}

function normalizedPath(path: string): string {
  const normalized = normalize(path).replace(/\\/gu, "/");
  const root = /^[A-Z]:\/$/iu.test(normalized) || normalized === "/";
  const value = root ? normalized : normalized.replace(/\/$/u, "");
  return process.platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
}

function canonicalRoot(input: string): string {
  if (typeof input !== "string" || input.trim() === "" || input.includes("\0")) return failInput("canonical_project_root");
  let absolute = resolve(input);
  try {
    const stat = statSync(absolute);
    if (!stat.isDirectory()) return fail("COORDINATION_PROJECT_ROOT_INVALID", "project root must be an existing directory", { root: absolute });
    absolute = realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "COORDINATION_PROJECT_ROOT_INVALID") throw error;
    return fail("COORDINATION_PROJECT_ROOT_INVALID", "project root must be an existing readable directory", { root: absolute });
  }
  return normalizedPath(absolute);
}

function gitCommonRoot(root: string): string | null {
  try {
    const raw = execFileSync("git", ["-C", root, "rev-parse", "--git-common-dir"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_500, windowsHide: true,
    }).trim();
    if (raw === "") return null;
    const common = realpathSync(resolve(root, raw));
    return common;
  } catch {
    return null;
  }
}

function gitWorktreeRoot(root: string): string | null {
  try {
    const raw = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_500, windowsHide: true,
    }).trim();
    if (raw === "") return null;
    return realpathSync(resolve(raw));
  } catch {
    return null;
  }
}

function gitCommonIdentity(root: string): string | null {
  const common = gitCommonRoot(root);
  return common === null ? null : `git-common:${hash(stablePath(common))}`;
}

function stablePath(path: string): string {
  const value = normalizedPath(path);
  return process.platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function projectIdForCanonicalRoot(canonical: string, repositoryIdentity: string | null): string {
  const commonRoot = gitCommonRoot(canonical);
  // Repository identity explains which checkout a root belongs to, while the
  // canonical root keeps distinct subprojects in the same monorepo separate.
  // The old repo-only key collapsed `repo` and `repo/src` into one namespace.
  let localIdentity = stablePath(canonical);
  if (commonRoot === null) {
    try {
      const stat = statSync(canonical, { bigint: true });
      if (stat.ino !== 0n) localIdentity = `${localIdentity}:fs:${stat.dev}:${stat.ino}`;
    } catch { /* retain the canonical path when the directory is unavailable */ }
  }
  // Repository identity is combined with the path relative to the concrete
  // worktree root. Linked worktrees therefore share a project namespace when
  // opened at the same subproject, while distinct subdirectories remain
  // isolated without leaking absolute worktree paths into the identity.
  const worktreeRoot = commonRoot === null ? null : gitWorktreeRoot(canonical);
  const relativeSubproject = worktreeRoot === null
    ? stablePath(canonical)
    : (() => {
      const value = relativePath(worktreeRoot, canonical).replace(/\\/gu, "/");
      return value === "" ? "." : value;
    })();
  const projectKey = commonRoot === null
    ? `path:${localIdentity}`
    : `git:${repositoryIdentity ?? stablePath(commonRoot)}\0root:${process.platform === "win32" ? relativeSubproject.toLocaleLowerCase("en-US") : relativeSubproject}`;
  return `prj_${hash(projectKey).slice(0, 40)}`;
}

export function deriveCoordinationProjectIdentity(root: string, declaredProject?: string): CoordinationProjectIdentity {
  const canonical = canonicalRoot(root);
  const label = declaredProject === undefined || declaredProject.trim() === ""
    ? basename(canonical)
    : requiredText(declaredProject, "declared_project", 256);
  const repositoryIdentity = gitCommonIdentity(canonical);
  return {
    project_id: projectIdForCanonicalRoot(canonical, repositoryIdentity),
    declared_project: label,
    canonical_project_root: canonical,
    repository_identity: repositoryIdentity,
  };
}

function validateIdentity(identity: CoordinationProjectIdentity): void {
  requiredText(identity.project_id, "project_id", 80);
  requiredText(identity.declared_project, "declared_project", 256);
  requiredText(identity.canonical_project_root, "canonical_project_root", 4_096);
  const canonical = canonicalRoot(identity.canonical_project_root);
  const repositoryIdentity = gitCommonIdentity(canonical);
  const expectedProjectId = projectIdForCanonicalRoot(canonical, repositoryIdentity);
  if (stablePath(canonical) !== stablePath(identity.canonical_project_root) || repositoryIdentity !== identity.repository_identity || expectedProjectId !== identity.project_id) {
    fail("COORDINATION_PROJECT_IDENTITY_CONFLICT", "project identity does not match its canonical root and repository", { project_id: identity.project_id });
  }
}

function upsertProject(db: DatabaseSync, identity: CoordinationProjectIdentity, timestamp: string): void {
  validateIdentity(identity);
  const existing = db.prepare("SELECT canonical_project_root,repository_identity FROM coordination_projects WHERE project_id=?")
    .get(identity.project_id) as Row | undefined;
  if (existing !== undefined && existing["repository_identity"] !== identity.repository_identity) {
    fail("COORDINATION_PROJECT_IDENTITY_CONFLICT", "project identity maps to a different repository", { project_id: identity.project_id });
  }
  db.prepare(`INSERT INTO coordination_projects(project_id,declared_project,canonical_project_root,repository_identity,created_at,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET declared_project=excluded.declared_project,updated_at=excluded.updated_at
      WHERE ifnull(coordination_projects.repository_identity,'')=ifnull(excluded.repository_identity,'')`)
    .run(identity.project_id, identity.declared_project, identity.canonical_project_root, identity.repository_identity, timestamp, timestamp);
  const row = db.prepare("SELECT canonical_project_root,repository_identity FROM coordination_projects WHERE project_id=?")
    .get(identity.project_id) as Row | undefined;
  if (row === undefined || row["repository_identity"] !== identity.repository_identity) {
    fail("COORDINATION_PROJECT_IDENTITY_CONFLICT", "project identity maps to a different repository", { project_id: identity.project_id });
  }
}

function insertEvent(
  db: DatabaseSync,
  input: {
    project_id: string;
    session_id?: string | null;
    task_id?: string | null;
    event_type: CoordinationEventType;
    timestamp: string;
    payload?: Record<string, unknown>;
    deduplication_key: string;
    evidence_classification: EvidenceClassification;
  },
): Row {
  if (!(COORDINATION_EVENT_TYPES as readonly string[]).includes(input.event_type)) return failInput("event_type");
  if (!(EVIDENCE_CLASSIFICATIONS as readonly string[]).includes(input.evidence_classification)) return failInput("evidence_classification");
  const dedupe = requiredText(input.deduplication_key, "deduplication_key", 400);
  // The legacy table has a global UNIQUE constraint. Scope the stored key by
  // project so identical source/idempotency keys from independent projects do
  // not collapse into one event; eventRow strips the internal prefix again.
  const scopedDedupe = `${input.project_id}\0${dedupe}`;
  const payload = jsonValue(input.payload ?? {}, "payload");
  const old = existingEventByDedupe(db, input.project_id, dedupe);
  if (old !== undefined) return { ...old, deduplicated: true };
  const eventId = randomUUID();
  db.prepare(`INSERT INTO coordination_events(event_id,project_id,session_id,task_id,event_type,timestamp,payload_json,deduplication_key,evidence_classification)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(eventId, input.project_id, input.session_id ?? null, input.task_id ?? null, input.event_type, input.timestamp, payload, scopedDedupe, input.evidence_classification);
  const row = db.prepare("SELECT cursor,event_id,deduplication_key FROM coordination_events WHERE event_id=?").get(eventId) as Row;
  return { ...row, deduplicated: false };
}

function existingEventByDedupe(db: DatabaseSync, projectId: string, dedupe: string): Row | undefined {
  const scoped = `${projectId}\0${dedupe}`;
  return db.prepare("SELECT * FROM coordination_events WHERE project_id=? AND (deduplication_key=? OR deduplication_key=?) ORDER BY cursor LIMIT 1").get(projectId, scoped, dedupe) as Row | undefined;
}

function sessionRow(db: DatabaseSync, sessionId: string): Row | undefined {
  return db.prepare(`SELECT s.*,p.declared_project,p.repository_identity AS project_repository_identity
    FROM coordination_sessions s JOIN coordination_projects p USING(project_id) WHERE s.session_id=?`).get(sessionId) as Row | undefined;
}

function normalizeSession(row: Row, currentMs: number): Row {
  const expired = row["status"] === "ACTIVE" || row["status"] === "BLOCKED"
    ? String(row["expires_at"]) <= iso(currentMs)
    : false;
  return {
    session_id: row["session_id"],
    project_id: row["project_id"],
    declared_project: row["declared_project"],
    canonical_project_root: row["canonical_project_root"],
    repository_identity: row["repository_identity"],
    declared_task: row["declared_task"],
    current_task_id: row["current_task_id"],
    status: expired ? "STALE" : row["status"],
    blockers: parseJson(row["blockers_json"], []),
    started_at: row["started_at"],
    last_heartbeat: row["last_heartbeat"],
    expires_at: row["expires_at"],
    generation: row["generation"],
    metadata: parseJson(row["metadata_json"]),
    updated_at: row["updated_at"],
  };
}

function expireSessions(db: DatabaseSync, timestamp: string, scope?: { project_id?: string; canonical_project_root?: string }): void {
  const clauses = ["status IN ('ACTIVE','BLOCKED')", "expires_at <= ?"];
  const args: unknown[] = [timestamp];
  if (scope?.project_id !== undefined) { clauses.push("project_id=?"); args.push(scope.project_id); }
  if (scope?.canonical_project_root !== undefined) { clauses.push("canonical_project_root=?"); args.push(scope.canonical_project_root); }
  const rows = db.prepare(`SELECT session_id,project_id,generation,canonical_project_root,expires_at FROM coordination_sessions WHERE ${clauses.join(" AND ")} ORDER BY session_id`).all(...args) as Row[];
  for (const row of rows) {
    const sessionId = String(row["session_id"]);
    const generation = Number(row["generation"]);
    const projectId = String(row["project_id"]);
    const changed = db.prepare("UPDATE coordination_sessions SET status='STALE',generation=generation+1,updated_at=? WHERE session_id=? AND status IN ('ACTIVE','BLOCKED') AND expires_at <= ?")
      .run(timestamp, sessionId, timestamp).changes > 0;
    if (changed) {
      insertEvent(db, {
        project_id: projectId,
        session_id: sessionId,
        event_type: "SESSION_STALE",
        timestamp,
        payload: { previous_generation: generation, expires_at: String(row["expires_at"] ?? "") },
        deduplication_key: `session-stale:${sessionId}:${generation}`,
        evidence_classification: "SYSTEM_DERIVED",
      });
    }
  }
}

/**
 * Expiry is a state transition because it appends SESSION_STALE. Avoid taking
 * a writer transaction for the common read-only case where no session has
 * expired, while retaining the transaction when a transition is needed.
 */
function expireSessionsBeforeRead(
  db: DatabaseSync,
  timestamp: string,
  scope?: { project_id?: string; canonical_project_root?: string },
): void {
  const clauses = ["status IN ('ACTIVE','BLOCKED')", "expires_at <= ?"];
  const args: unknown[] = [timestamp];
  if (scope?.project_id !== undefined) { clauses.push("project_id=?"); args.push(scope.project_id); }
  if (scope?.canonical_project_root !== undefined) { clauses.push("canonical_project_root=?"); args.push(scope.canonical_project_root); }
  const candidate = db.prepare(`SELECT 1 AS expired FROM coordination_sessions WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...args);
  if (candidate !== undefined) withTransaction(db, () => expireSessions(db, timestamp, scope));
}

function ensureProjectMatchesSession(db: DatabaseSync, identity: CoordinationProjectIdentity, sessionId: string): Row {
  const row = sessionRow(db, requiredText(sessionId, "session_id", 256));
  if (row === undefined) return fail("COORDINATION_SESSION_NOT_FOUND", "session is not registered", { session_id: sessionId });
  if (row["project_id"] !== identity.project_id
    || stablePath(String(row["canonical_project_root"] ?? "")) !== stablePath(identity.canonical_project_root)) {
    return fail("COORDINATION_PROJECT_SCOPE_MISMATCH", "session belongs to a different project root", { session_id: sessionId });
  }
  return row;
}

function assertMutableSession(row: Row, timestamp: string): void {
  const status = String(row["status"]);
  if (status === "COMPLETED" || status === "FAILED") fail("COORDINATION_SESSION_TERMINAL", "terminal sessions cannot be modified", { session_id: row["session_id"], status });
  if (status === "STALE") fail("COORDINATION_SESSION_STALE", "session heartbeat has expired; heartbeat the session before mutating it", { session_id: row["session_id"] });
  if ((status === "ACTIVE" || status === "BLOCKED") && String(row["expires_at"]) <= timestamp) {
    fail("COORDINATION_SESSION_STALE", "session heartbeat has expired; heartbeat the session before mutating it", { session_id: row["session_id"] });
  }
}

export function registerCoordinationSession(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  input: CoordinationSessionInput,
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const sessionId = requiredText(input.session_id, "session_id", 256);
  const task = optionalText(input.declared_task, "declared_task", 2_000) ?? null;
  if (task !== null) jsonValue({ declared_task: task }, "declared_task", 2_100);
  const expiresIn = ttl(input.ttl_ms);
  const metadata = input.metadata === undefined ? "{}" : jsonValue(input.metadata, "metadata", MAX_METADATA_CHARS);
  const timestamp = iso(nowMs(clock));
  const dedupe = input.idempotency_key === undefined
    ? `session-register:${sessionId}`
    : `session-register:${sessionId}:${requiredText(input.idempotency_key, "idempotency_key", 200)}`;
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    upsertProject(db, identity, timestamp);
    const existing = sessionRow(db, sessionId);
    if (existing !== undefined) {
      if (existing["project_id"] !== identity.project_id
        || stablePath(String(existing["canonical_project_root"] ?? "")) !== stablePath(identity.canonical_project_root)) {
        fail("COORDINATION_SESSION_IDENTITY_CONFLICT", "session id is already registered to a different project root", { session_id: sessionId });
      }
      return { registered: true, deduplicated: true, session: normalizeSession(existing, nowMs(clock)) };
    }
    const expiry = iso(nowMs(clock) + expiresIn);
    db.prepare(`INSERT INTO coordination_sessions(session_id,project_id,canonical_project_root,repository_identity,declared_task,current_task_id,
      status,blockers_json,started_at,last_heartbeat,expires_at,generation,metadata_json,updated_at)
      VALUES(?,?,?,?,?,NULL,'ACTIVE','[]',?,?,?,1,?,?)`)
      .run(sessionId, identity.project_id, identity.canonical_project_root, identity.repository_identity, task, timestamp, timestamp, expiry, metadata, timestamp);
    insertEvent(db, {
      project_id: identity.project_id, session_id: sessionId, event_type: "SESSION_REGISTERED", timestamp,
      payload: { declared_project: identity.declared_project, declared_task: task }, deduplication_key: dedupe,
      evidence_classification: "AGENT_CLAIM",
    });
    const row = sessionRow(db, sessionId)!;
    return { registered: true, deduplicated: false, session: normalizeSession(row, nowMs(clock)) };
  });
}

export function getCoordinationSession(db: DatabaseSync, sessionId: string, clock?: Clock): Row | null {
  const timestamp = iso(nowMs(clock));
  expireSessionsBeforeRead(db, timestamp);
  const row = sessionRow(db, requiredText(sessionId, "session_id", 256));
  return row === undefined ? null : normalizeSession(row, nowMs(clock));
}

function projectScope(options: { project_id?: string; canonical_project_root?: string }): { project_id?: string; canonical_project_root?: string } {
  const projectId = options.project_id === undefined ? undefined : requiredText(options.project_id, "project_id", 80);
  const root = options.canonical_project_root === undefined ? undefined : canonicalRoot(options.canonical_project_root);
  return { ...(projectId === undefined ? {} : { project_id: projectId }), ...(root === undefined ? {} : { canonical_project_root: root }) };
}

function boundedLimit(value: number | undefined, defaultValue = 50): number {
  if (value === undefined) return defaultValue;
  if (!Number.isInteger(value) || value < 1) return failInput("limit", "must be a positive integer");
  return Math.min(MAX_PAGE_SIZE, value);
}

export function listCoordinationSessions(
  db: DatabaseSync,
  options: { project_id?: string; canonical_project_root?: string; limit?: number; include_terminal?: boolean; include_stale?: boolean } = {},
  clock?: Clock,
): Row[] {
  if (options.include_stale !== undefined && typeof options.include_stale !== "boolean") return failInput("include_stale");
  const scope = projectScope(options);
  const limit = boundedLimit(options.limit, 100);
  const timestamp = iso(nowMs(clock));
  expireSessionsBeforeRead(db, timestamp, scope);
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (scope.project_id !== undefined) { clauses.push("s.project_id=?"); args.push(scope.project_id); }
  if (scope.canonical_project_root !== undefined) { clauses.push("s.canonical_project_root=?"); args.push(scope.canonical_project_root); }
  if (options.include_terminal !== true) clauses.push("s.status NOT IN ('COMPLETED','FAILED')");
  if (options.include_stale === false) clauses.push("s.status <> 'STALE'");
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`SELECT s.*,p.declared_project,p.repository_identity AS project_repository_identity
    FROM coordination_sessions s JOIN coordination_projects p USING(project_id) ${where}
    ORDER BY CASE s.status WHEN 'ACTIVE' THEN 0 WHEN 'BLOCKED' THEN 1 WHEN 'STALE' THEN 2 ELSE 3 END,
      s.last_heartbeat DESC,s.session_id LIMIT ?`).all(...args, limit) as Row[];
  return rows.map((row) => normalizeSession(row, nowMs(clock)));
}

export function updateCoordinationSession(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  sessionId: string,
  patch: CoordinationSessionPatch,
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const timestamp = iso(nowMs(clock));
  const status = patch.status;
  if (status !== undefined && status !== "ACTIVE" && status !== "BLOCKED") return failInput("status");
  const blockers = patch.blockers === undefined ? undefined : stringList(patch.blockers, "blockers", { maxItems: 32, maxChars: 2_000 });
  const declaredTask = patch.declared_task === undefined ? undefined : optionalText(patch.declared_task, "declared_task", 2_000) ?? null;
  if (blockers !== undefined) jsonValue(blockers, "blockers", MAX_LIST_JSON_CHARS);
  if (declaredTask !== undefined && declaredTask !== null) jsonValue({ declared_task: declaredTask }, "declared_task", 2_100);
  const idempotencyKey = patch.idempotency_key === undefined ? undefined : requiredText(patch.idempotency_key, "idempotency_key", 200);
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    const old = ensureProjectMatchesSession(db, identity, sessionId);
    const requestKey = idempotencyKey === undefined ? undefined : `session-update:${sessionId}:${idempotencyKey}`;
    if (requestKey !== undefined && existingEventByDedupe(db, identity.project_id, requestKey) !== undefined) {
      return normalizeSession(old, nowMs(clock));
    }
    assertMutableSession(old, timestamp);
    let taskId: string | null | undefined;
    if (patch.current_task_id !== undefined) {
      taskId = patch.current_task_id === null ? null : requiredText(patch.current_task_id, "current_task_id", 256);
      if (taskId !== null) {
        const task = db.prepare("SELECT owner_session_id,project_id FROM coordination_tasks WHERE task_id=?").get(taskId) as Row | undefined;
        if (task === undefined || task["owner_session_id"] !== sessionId || task["project_id"] !== identity.project_id) {
          fail("COORDINATION_TASK_OWNERSHIP_REQUIRED", "current task must belong to this session and project", { task_id: taskId });
        }
      }
    }
    const nextStatus = status ?? (blockers === undefined ? undefined : blockers.length > 0 ? "BLOCKED" : old["status"] === "BLOCKED" ? "ACTIVE" : undefined);
    const statusChanged = nextStatus !== undefined && nextStatus !== old["status"];
    const blockersJson = blockers === undefined ? undefined : JSON.stringify(blockers);
    const nextDeclaredTask = declaredTask === undefined ? old["declared_task"] : declaredTask;
    const nextTaskId = taskId === undefined ? old["current_task_id"] : taskId;
    const blockersChanged = blockersJson !== undefined && blockersJson !== old["blockers_json"];
    const taskChanged = nextDeclaredTask !== old["declared_task"] || nextTaskId !== old["current_task_id"];
    if (!statusChanged && !blockersChanged && !taskChanged) {
      if (requestKey !== undefined) {
        insertEvent(db, {
          project_id: identity.project_id, session_id: sessionId, event_type: "SESSION_STATUS_CHANGED", timestamp,
          payload: {
            previous_status: old["status"], status: old["status"], blockers: parseJson(old["blockers_json"], []),
            declared_task: old["declared_task"], current_task_id: old["current_task_id"], no_op: true,
          }, deduplication_key: requestKey, evidence_classification: "AGENT_CLAIM",
        });
      }
      return normalizeSession(old, nowMs(clock));
    }
    db.prepare(`UPDATE coordination_sessions SET status=?,blockers_json=?,declared_task=?,current_task_id=?,generation=generation+1,updated_at=?
      WHERE session_id=? AND project_id=?`)
      .run(nextStatus ?? old["status"], blockersJson ?? old["blockers_json"], nextDeclaredTask ?? null, nextTaskId ?? null, timestamp, sessionId, identity.project_id);
    if (statusChanged || blockersChanged || taskChanged) insertEvent(db, {
      project_id: identity.project_id, session_id: sessionId, event_type: "SESSION_STATUS_CHANGED", timestamp,
      payload: {
        previous_status: old["status"], status: nextStatus ?? old["status"],
        blockers: blockers ?? parseJson(old["blockers_json"], []),
        declared_task: nextDeclaredTask,
        current_task_id: nextTaskId,
      },
      deduplication_key: requestKey ?? `session-status:${sessionId}:${Number(old["generation"]) + 1}`,
      evidence_classification: "AGENT_CLAIM",
    });
    const row = sessionRow(db, sessionId)!;
    return normalizeSession(row, nowMs(clock));
  });
}

export function heartbeatCoordinationSession(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  sessionId: string,
  options: { ttl_ms?: number; idempotency_key?: string } = {},
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const currentMs = nowMs(clock);
  const timestamp = iso(currentMs);
  const expiry = iso(currentMs + ttl(options.ttl_ms));
  const session = requiredText(sessionId, "session_id", 256);
  const idempotency = options.idempotency_key === undefined
    ? `${currentMs}`
    : requiredText(options.idempotency_key, "idempotency_key", 200);
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    const old = ensureProjectMatchesSession(db, identity, session);
    if (old["status"] === "COMPLETED" || old["status"] === "FAILED") {
      fail("COORDINATION_SESSION_TERMINAL", "terminal sessions cannot heartbeat", { session_id: session });
    }
    const dedupe = `session-heartbeat:${session}:${idempotency}`;
    const previous = existingEventByDedupe(db, identity.project_id, dedupe);
    if (previous !== undefined) return normalizeSession(old, currentMs);
    const wasExpired = (old["status"] === "STALE") || String(old["expires_at"]) <= timestamp;
    const priorBlockers = parseJson(old["blockers_json"], []);
    const nextStatus = wasExpired ? (Array.isArray(priorBlockers) && priorBlockers.length > 0 ? "BLOCKED" : "ACTIVE") : old["status"];
    const generation = Number(old["generation"]) + 1;
    db.prepare(`UPDATE coordination_sessions SET status=?,last_heartbeat=?,expires_at=?,generation=?,updated_at=? WHERE session_id=? AND project_id=?`)
      .run(nextStatus, timestamp, expiry, generation, timestamp, session, identity.project_id);
    insertEvent(db, {
      project_id: identity.project_id, session_id: session, event_type: "SESSION_HEARTBEAT", timestamp,
      payload: { last_heartbeat: timestamp, expires_at: expiry },
      deduplication_key: `session-heartbeat:${session}:${idempotency}`,
      evidence_classification: "OBSERVED",
    });
    if (wasExpired) insertEvent(db, {
      project_id: identity.project_id, session_id: session, event_type: "SESSION_STATUS_CHANGED", timestamp,
      payload: { previous_status: "STALE", status: nextStatus, reason: "heartbeat_recovery" },
      deduplication_key: `session-recovered:${session}:${generation}`,
      evidence_classification: "SYSTEM_DERIVED",
    });
    return normalizeSession(sessionRow(db, session)!, currentMs);
  });
}

export function finishCoordinationSession(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  sessionId: string,
  status: "COMPLETED" | "FAILED" = "COMPLETED",
  clock?: Clock,
): Row {
  validateIdentity(identity);
  if (status !== "COMPLETED" && status !== "FAILED") return failInput("status");
  const timestamp = iso(nowMs(clock));
  const session = requiredText(sessionId, "session_id", 256);
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    const old = ensureProjectMatchesSession(db, identity, session);
    if (old["status"] === "COMPLETED" || old["status"] === "FAILED") return normalizeSession(old, nowMs(clock));
    db.prepare("UPDATE coordination_sessions SET status=?,expires_at=?,generation=generation+1,updated_at=? WHERE session_id=? AND project_id=?")
      .run(status, timestamp, timestamp, session, identity.project_id);
    insertEvent(db, {
      project_id: identity.project_id, session_id: session, event_type: "SESSION_FINISHED", timestamp,
      payload: { status }, deduplication_key: `session-finished:${session}:${status}`,
      evidence_classification: "AGENT_CLAIM",
    });
    return normalizeSession(sessionRow(db, session)!, nowMs(clock));
  });
}

export function publishCoordinationWarning(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  sessionId: string,
  input: CoordinationWarningInput,
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const session = requiredText(sessionId, "session_id", 256);
  const message = requiredText(input.message, "message", 2_000);
  jsonValue({ message }, "message", 2_100);
  const taskId = input.task_id === undefined ? null : requiredText(input.task_id, "task_id", 256);
  const idempotency = input.idempotency_key === undefined
    ? randomUUID()
    : requiredText(input.idempotency_key, "idempotency_key", 200);
  const timestamp = iso(nowMs(clock));
  return withTransaction(db, () => {
    const owner = ensureProjectMatchesSession(db, identity, session);
    assertMutableSession(owner, timestamp);
    const event = insertEvent(db, {
      project_id: identity.project_id,
      session_id: session,
      task_id: taskId,
      event_type: "COORDINATION_WARNING",
      timestamp,
      payload: { message, details: input.details ?? {} },
      deduplication_key: `coordination-warning:${session}:${idempotency}`,
      evidence_classification: "AGENT_CLAIM",
    });
    const row = db.prepare("SELECT * FROM coordination_events WHERE event_id=?").get(event["event_id"]) as Row;
    return { ...eventRow(row), deduplicated: event["deduplicated"] };
  });
}

function fingerprintTask(input: Omit<CoordinationTaskInput, "idempotency_key">): string {
  const normalizeText = (value: string): string => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
  const value = {
    title: normalizeText(input.title),
    description: normalizeText(input.description ?? ""),
    affected_components: stringList(input.affected_components, "affected_components").map(normalizeText),
    declared_file_scope: stringList(input.declared_file_scope, "declared_file_scope", { paths: true }).map(normalizeText),
  };
  return hash(JSON.stringify(value));
}

function normalizeTask(row: Row, duplicateOf?: string | null): Row {
  return {
    task_id: row["task_id"],
    owner_session_id: row["owner_session_id"],
    project_id: row["project_id"],
    title: row["title"],
    description: row["description"],
    status: row["status"],
    dependencies: parseJson(row["dependencies_json"], []),
    affected_components: parseJson(row["affected_components_json"], []),
    declared_file_scope: parseJson(row["declared_file_scope_json"], []),
    fingerprint: row["fingerprint"],
    created_at: row["created_at"],
    updated_at: row["updated_at"],
    duplicate_of: duplicateOf ?? null,
  };
}

function taskRow(db: DatabaseSync, taskId: string): Row | undefined {
  return db.prepare("SELECT * FROM coordination_tasks WHERE task_id=?").get(taskId) as Row | undefined;
}

function ensureTaskOwner(db: DatabaseSync, identity: CoordinationProjectIdentity, sessionId: string, taskId: string): Row {
  const task = taskRow(db, taskId);
  if (task === undefined) return fail("COORDINATION_TASK_NOT_FOUND", "task is not registered", { task_id: taskId });
  if (task["project_id"] !== identity.project_id || task["owner_session_id"] !== sessionId) {
    return fail("COORDINATION_TASK_OWNERSHIP_REQUIRED", "only the owning session can modify this task", { task_id: taskId });
  }
  return task;
}

function taskEventType(status: string, created: boolean, previousStatus?: string): CoordinationEventType {
  if (created) return "TASK_CREATED";
  if (status === previousStatus) return "TASK_UPDATED";
  if (status === "COMPLETED") return "TASK_COMPLETED";
  if (status === "BLOCKED") return "TASK_BLOCKED";
  if (status === "FAILED") return "TASK_FAILED";
  return "TASK_UPDATED";
}

export function createCoordinationTask(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  ownerSessionId: string,
  input: CoordinationTaskInput,
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const owner = requiredText(ownerSessionId, "owner_session_id", 256);
  const title = requiredText(input.title, "title", 500);
  const description = optionalText(input.description, "description", 10_000) ?? "";
  jsonValue({ title, description }, "task");
  const status = input.status ?? "ACTIVE";
  if (!(TASK_STATUSES as readonly string[]).includes(status)) return failInput("status");
  const dependencies = stringList(input.dependencies, "dependencies");
  const components = stringList(input.affected_components, "affected_components");
  const fileScope = stringList(input.declared_file_scope, "declared_file_scope", { paths: true });
  const fingerprint = fingerprintTask({ title, description, affected_components: components, declared_file_scope: fileScope });
  const requestKey = input.idempotency_key === undefined
    ? undefined
    : `task-create:${owner}:${requiredText(input.idempotency_key, "idempotency_key", 200)}`;
  const timestamp = iso(nowMs(clock));
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    const session = ensureProjectMatchesSession(db, identity, owner);
    if (requestKey !== undefined) {
      const previous = existingEventByDedupe(db, identity.project_id, requestKey);
      if (previous !== undefined && previous["task_id"] !== undefined && previous["task_id"] !== null) {
        const priorTask = taskRow(db, String(previous["task_id"]));
        if (priorTask !== undefined) {
          const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
            .all(identity.project_id, priorTask["fingerprint"], priorTask["task_id"]) as Row[];
          return {
            task: normalizeTask(priorTask, duplicates[0]?.["task_id"] === undefined ? null : String(duplicates[0]["task_id"])),
            deduplicated: true,
            duplicate_of: duplicates[0]?.["task_id"] ?? null,
            duplicate_count: duplicates.length,
            event_cursor: previous["cursor"],
          };
        }
      }
    }
    const existing = db.prepare("SELECT * FROM coordination_tasks WHERE owner_session_id=? AND project_id=? AND fingerprint=?")
      .get(owner, identity.project_id, fingerprint) as Row | undefined;
    if (existing !== undefined) {
      const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
        .all(identity.project_id, fingerprint, existing["task_id"]) as Row[];
      let eventCursor: unknown = undefined;
      if (requestKey !== undefined) {
        const event = insertEvent(db, {
          project_id: identity.project_id, session_id: owner, task_id: String(existing["task_id"]), event_type: "TASK_UPDATED", timestamp,
          payload: { fingerprint, no_op: true, duplicate_of: existing["task_id"] }, deduplication_key: requestKey,
          evidence_classification: "AGENT_CLAIM",
        });
        eventCursor = event["cursor"];
      }
      return { task: normalizeTask(existing), deduplicated: true, duplicate_of: duplicates[0]?.["task_id"] ?? null, duplicate_count: duplicates.length, ...(eventCursor === undefined ? {} : { event_cursor: eventCursor }) };
    }
    assertMutableSession(session, timestamp);
    const taskId = `task_${randomUUID().replace(/-/gu, "")}`;
    db.prepare(`INSERT INTO coordination_tasks(task_id,owner_session_id,project_id,title,description,status,dependencies_json,
      affected_components_json,declared_file_scope_json,fingerprint,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(taskId, owner, identity.project_id, title, description, status, JSON.stringify(dependencies), JSON.stringify(components), JSON.stringify(fileScope), fingerprint, timestamp, timestamp);
    db.prepare("UPDATE coordination_sessions SET declared_task=?,current_task_id=?,generation=generation+1,updated_at=? WHERE session_id=? AND project_id=?")
      .run(title, taskId, timestamp, owner, identity.project_id);
    const event = insertEvent(db, {
      project_id: identity.project_id, session_id: owner, task_id: taskId, event_type: "TASK_CREATED", timestamp,
      payload: { title, status, fingerprint }, deduplication_key: requestKey ?? `task-created:${taskId}`,
      evidence_classification: "AGENT_CLAIM",
    });
    const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
      .all(identity.project_id, fingerprint, taskId) as Row[];
    const duplicateOf = duplicates[0]?.["task_id"] ?? null;
    if (duplicateOf !== null) insertEvent(db, {
      project_id: identity.project_id, session_id: owner, task_id: taskId, event_type: "COORDINATION_WARNING", timestamp,
      payload: { warning: "DUPLICATE_TASK_FINGERPRINT", duplicate_of: duplicateOf, fingerprint },
      deduplication_key: `duplicate-task-warning:${identity.project_id}:${taskId}`,
      evidence_classification: "SYSTEM_DERIVED",
    });
    return { task: normalizeTask(taskRow(db, taskId)!, duplicateOf === null ? null : String(duplicateOf)), deduplicated: false,
      duplicate_of: duplicateOf, duplicate_count: duplicates.length, event_cursor: event["cursor"] };
  });
}

export function getCoordinationTask(db: DatabaseSync, identity: CoordinationProjectIdentity, taskId: string): Row | null {
  validateIdentity(identity);
  return getCoordinationTaskForScope(db, taskId, { project_id: identity.project_id });
}

/** Read one task without requiring a caller-owned project identity. */
export function getCoordinationTaskForScope(
  db: DatabaseSync,
  taskId: string,
  options: { project_id?: string; canonical_project_root?: string } = {},
): Row | null {
  const scope = projectScope(options);
  const clauses = ["t.task_id=?"];
  const args: unknown[] = [requiredText(taskId, "task_id", 256)];
  if (scope.project_id !== undefined) { clauses.push("t.project_id=?"); args.push(scope.project_id); }
  if (scope.canonical_project_root !== undefined) {
    // The project registry keeps one representative root for a shared
    // repository namespace. Tasks retain their owning session, which is the
    // authoritative worktree root for canonical-root filtering.
    clauses.push("t.owner_session_id IN (SELECT session_id FROM coordination_sessions WHERE project_id=t.project_id AND canonical_project_root=?)");
    args.push(scope.canonical_project_root);
  }
  const task = db.prepare(`SELECT t.* FROM coordination_tasks t WHERE ${clauses.join(" AND ")} LIMIT 1`).get(...args) as Row | undefined;
  if (task === undefined) return null;
  const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
    .all(task["project_id"], task["fingerprint"], task["task_id"]) as Row[];
  return normalizeTask(task, duplicates[0]?.["task_id"] === undefined ? null : String(duplicates[0]["task_id"]));
}

export function listCoordinationTasks(
  db: DatabaseSync,
  options: { project_id?: string; canonical_project_root?: string; status?: CoordinationTaskStatus; limit?: number } = {},
): Row[] {
  const scope = projectScope(options);
  const limit = boundedLimit(options.limit, 100);
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (scope.project_id !== undefined) { clauses.push("t.project_id=?"); args.push(scope.project_id); }
  if (scope.canonical_project_root !== undefined) {
    clauses.push("t.owner_session_id IN (SELECT session_id FROM coordination_sessions WHERE project_id=t.project_id AND canonical_project_root=?)");
    args.push(scope.canonical_project_root);
  }
  if (options.status !== undefined) {
    if (!(TASK_STATUSES as readonly string[]).includes(options.status)) return failInput("status");
    clauses.push("t.status=?"); args.push(options.status);
  }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db.prepare(`SELECT t.* FROM coordination_tasks t ${where} ORDER BY t.updated_at DESC,t.task_id LIMIT ?`).all(...args, limit) as Row[];
  return rows.map((row) => {
    const duplicate = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id LIMIT 1")
      .get(row["project_id"], row["fingerprint"], row["task_id"]) as Row | undefined;
    return normalizeTask(row, duplicate === undefined ? null : String(duplicate["task_id"]));
  });
}

export function updateCoordinationTask(
  db: DatabaseSync,
  identity: CoordinationProjectIdentity,
  ownerSessionId: string,
  taskId: string,
  patch: CoordinationTaskPatch,
  clock?: Clock,
): Row {
  validateIdentity(identity);
  const owner = requiredText(ownerSessionId, "owner_session_id", 256);
  const id = requiredText(taskId, "task_id", 256);
  const timestamp = iso(nowMs(clock));
  return withTransaction(db, () => {
    expireSessions(db, timestamp, { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root });
    const session = ensureProjectMatchesSession(db, identity, owner);
    const old = ensureTaskOwner(db, identity, owner, id);
    const title = patch.title === undefined ? String(old["title"]) : requiredText(patch.title, "title", 500);
    const description = patch.description === undefined ? String(old["description"]) : (patch.description === "" ? "" : requiredText(patch.description, "description", 10_000));
    jsonValue({ title, description }, "task");
    const status = patch.status ?? old["status"] as CoordinationTaskStatus;
    if (!(TASK_STATUSES as readonly string[]).includes(String(status))) return failInput("status");
    const dependencies = patch.dependencies === undefined ? parseJson(old["dependencies_json"], []) as string[] : stringList(patch.dependencies, "dependencies");
    const components = patch.affected_components === undefined ? parseJson(old["affected_components_json"], []) as string[] : stringList(patch.affected_components, "affected_components");
    const fileScope = patch.declared_file_scope === undefined ? parseJson(old["declared_file_scope_json"], []) as string[] : stringList(patch.declared_file_scope, "declared_file_scope", { paths: true });
    const fingerprint = fingerprintTask({ title, description, affected_components: components, declared_file_scope: fileScope });
    const requestKey = patch.idempotency_key === undefined
      ? undefined
      : `task-updated:${id}:${requiredText(patch.idempotency_key, "idempotency_key", 200)}`;
    if (requestKey !== undefined) {
      const previous = existingEventByDedupe(db, identity.project_id, requestKey);
      if (previous !== undefined) {
        const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
          .all(identity.project_id, old["fingerprint"], id) as Row[];
        return {
          task: normalizeTask(old, duplicates[0]?.["task_id"] === undefined ? null : String(duplicates[0]["task_id"])),
          duplicate_of: duplicates[0]?.["task_id"] ?? null,
          event_cursor: previous["cursor"],
          deduplicated: true,
        };
      }
    }
    assertMutableSession(session, timestamp);
    if (title === old["title"] && description === old["description"] && status === old["status"]
      && JSON.stringify(dependencies) === old["dependencies_json"]
      && JSON.stringify(components) === old["affected_components_json"]
      && JSON.stringify(fileScope) === old["declared_file_scope_json"]) {
      if (requestKey !== undefined) {
        const event = insertEvent(db, {
          project_id: identity.project_id, session_id: owner, task_id: id, event_type: "TASK_UPDATED", timestamp,
          payload: { title, status, fingerprint, no_op: true }, deduplication_key: requestKey,
          evidence_classification: "AGENT_CLAIM",
        });
        return { task: normalizeTask(old), duplicate_of: null, event_cursor: event["cursor"], deduplicated: true };
      }
      return { task: normalizeTask(old), duplicate_of: null, event_cursor: null, deduplicated: true };
    }
    db.prepare(`UPDATE coordination_tasks SET title=?,description=?,status=?,dependencies_json=?,affected_components_json=?,
      declared_file_scope_json=?,fingerprint=?,updated_at=? WHERE task_id=? AND owner_session_id=? AND project_id=?`)
      .run(title, description, status, JSON.stringify(dependencies), JSON.stringify(components), JSON.stringify(fileScope), fingerprint, timestamp, id, owner, identity.project_id);
    if (String(session["current_task_id"] ?? "") === id) {
      if (status === "COMPLETED" || status === "FAILED") {
        const declaredTask = String(session["declared_task"] ?? "") === String(old["title"] ?? "") ? null : session["declared_task"];
        db.prepare("UPDATE coordination_sessions SET declared_task=?,current_task_id=NULL,generation=generation+1,updated_at=? WHERE session_id=? AND project_id=?")
          .run(declaredTask, timestamp, owner, identity.project_id);
      } else if (title !== old["title"]) {
        db.prepare("UPDATE coordination_sessions SET declared_task=?,generation=generation+1,updated_at=? WHERE session_id=? AND project_id=?")
          .run(title, timestamp, owner, identity.project_id);
      }
    }
    const eventType = taskEventType(String(status), false, String(old["status"]));
    const eventKey = requestKey ?? (patch.idempotency_key === undefined
      ? `task-updated:${id}:${Number(new Date(timestamp).getTime())}:${status}`
      : `task-updated:${id}:${requiredText(patch.idempotency_key, "idempotency_key", 200)}`);
    const event = insertEvent(db, {
      project_id: identity.project_id, session_id: owner, task_id: id, event_type: eventType, timestamp,
      payload: { title, previous_status: old["status"], status, fingerprint },
      deduplication_key: eventKey,
      evidence_classification: "AGENT_CLAIM",
    });
    const duplicates = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id")
      .all(identity.project_id, fingerprint, id) as Row[];
    return { task: normalizeTask(taskRow(db, id)!, duplicates[0]?.["task_id"] === undefined ? null : String(duplicates[0]["task_id"])), duplicate_of: duplicates[0]?.["task_id"] ?? null, event_cursor: event["cursor"] };
  });
}

function eventRow(row: Row): Row {
  const projectId = String(row["project_id"] ?? "");
  const storedDedupe = String(row["deduplication_key"] ?? "");
  const prefix = `${projectId}\0`;
  return {
    event_id: row["event_id"],
    cursor: Number(row["cursor"]),
    project_id: row["project_id"],
    session_id: row["session_id"],
    task_id: row["task_id"],
    event_type: row["event_type"],
    timestamp: row["timestamp"],
    payload: parseJson(row["payload_json"]),
    deduplication_key: storedDedupe.startsWith(prefix) ? storedDedupe.slice(prefix.length) : row["deduplication_key"],
    evidence_classification: row["evidence_classification"],
  };
}

export function readCoordinationEvents(db: DatabaseSync, options: CoordinationEventOptions = {}): Row[] {
  const after = options.after_cursor ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) return failInput("after_cursor");
  const scope = projectScope(options);
  const clauses = ["cursor > ?"];
  const args: unknown[] = [after];
  if (scope.project_id !== undefined) { clauses.push("project_id=?"); args.push(scope.project_id); }
  if (scope.canonical_project_root !== undefined) {
    clauses.push("session_id IN (SELECT session_id FROM coordination_sessions WHERE project_id=coordination_events.project_id AND canonical_project_root=?)");
    args.push(scope.canonical_project_root);
  }
  const limit = boundedLimit(options.limit, 50);
  const timestamp = iso(nowMs(options.now));
  expireSessionsBeforeRead(db, timestamp, scope);
  return (db.prepare(`SELECT * FROM coordination_events WHERE ${clauses.join(" AND ")} ORDER BY cursor ASC LIMIT ?`).all(...args, limit) as Row[]).map(eventRow);
}

function duplicateGroups(db: DatabaseSync, projectIds: string[], sessionIds: string[], limit: number): Row[] {
  if (projectIds.length === 0 || sessionIds.length === 0) return [];
  const projectPlaceholders = projectIds.map(() => "?").join(",");
  const sessionPlaceholders = sessionIds.map(() => "?").join(",");
  const groups = db.prepare(`SELECT project_id,fingerprint,count(*) AS count FROM coordination_tasks
    WHERE project_id IN (${projectPlaceholders}) AND owner_session_id IN (${sessionPlaceholders})
      AND status IN ('ACTIVE','BLOCKED') GROUP BY project_id,fingerprint HAVING count(*)>1
    ORDER BY count(*) DESC,project_id,fingerprint LIMIT ?`).all(...projectIds, ...sessionIds, limit) as Row[];
  return groups.map((group) => ({
    project_id: group["project_id"],
    fingerprint: group["fingerprint"],
    count: Number(group["count"]),
    tasks: (db.prepare(`SELECT task_id,owner_session_id,title,status,created_at FROM coordination_tasks
      WHERE project_id=? AND fingerprint=? AND owner_session_id IN (${sessionPlaceholders})
        AND status IN ('ACTIVE','BLOCKED') ORDER BY created_at,task_id LIMIT 20`)
      .all(group["project_id"], group["fingerprint"], ...sessionIds) as Row[]).map((row) => ({
      task_id: row["task_id"], owner_session_id: row["owner_session_id"], title: row["title"], status: row["status"], created_at: row["created_at"],
    })),
  }));
}

export function getCoordinationSnapshot(db: DatabaseSync, options: CoordinationSnapshotOptions = {}): Row {
  const scope = projectScope(options);
  const maxRows = boundedLimit(options.limit, 50);
  const maxBytes = options.max_bytes ?? 24_000;
  if (!Number.isInteger(maxBytes) || maxBytes < 1_024 || maxBytes > 64_000) return failInput("max_bytes", "must be from 1024 to 64000");
  const currentMs = nowMs(options.now);
  const timestamp = iso(currentMs);
  expireSessionsBeforeRead(db, timestamp, scope);
  {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (scope.project_id !== undefined) { clauses.push("project_id=?"); args.push(scope.project_id); }
    if (scope.canonical_project_root !== undefined) { clauses.push("s.canonical_project_root=?"); args.push(scope.canonical_project_root); }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const sessionRows = db.prepare(`SELECT s.*,p.declared_project,p.repository_identity AS project_repository_identity
      FROM coordination_sessions s JOIN coordination_projects p USING(project_id)
      ${where ? `${where} AND ` : "WHERE "}s.status IN ('ACTIVE','BLOCKED','STALE')
      ORDER BY CASE s.status WHEN 'ACTIVE' THEN 0 WHEN 'BLOCKED' THEN 1 WHEN 'STALE' THEN 2 ELSE 3 END,
      s.last_heartbeat DESC,s.session_id LIMIT ?`).all(...args, maxRows) as Row[];
    const sessions = sessionRows.map((row) => normalizeSession(row, currentMs));
    const projectIds = [...new Set(sessions.map((row) => String(row["project_id"])))];
    const projectRows = projectIds.length === 0 ? [] : db.prepare(`SELECT project_id,declared_project,canonical_project_root,repository_identity
      FROM coordination_projects WHERE project_id IN (${projectIds.map(() => "?").join(",")}) ORDER BY canonical_project_root,project_id`).all(...projectIds) as Row[];
    const activeSessions = sessions.filter((row) => row["status"] === "ACTIVE" || row["status"] === "BLOCKED");
    const staleSessions = sessions.filter((row) => row["status"] === "STALE");
    const sessionIds = sessions.map((row) => String(row["session_id"]));
    const taskClauses = projectIds.length === 0 || sessionIds.length === 0
      ? "1=0"
      : `project_id IN (${projectIds.map(() => "?").join(",")}) AND owner_session_id IN (${sessionIds.map(() => "?").join(",")})
        AND status IN ('ACTIVE','BLOCKED')`;
    const taskRows = db.prepare(`SELECT * FROM coordination_tasks WHERE ${taskClauses} ORDER BY updated_at DESC,task_id LIMIT ?`)
      .all(...projectIds, ...sessionIds, maxRows) as Row[];
    const tasks = taskRows.map((row) => {
      const duplicate = db.prepare("SELECT task_id FROM coordination_tasks WHERE project_id=? AND fingerprint=? AND task_id<>? ORDER BY created_at,task_id LIMIT 1")
        .get(row["project_id"], row["fingerprint"], row["task_id"]) as Row | undefined;
      return normalizeTask(row, duplicate === undefined ? null : String(duplicate["task_id"]));
    });
    // A snapshot is bounded by rows as well as bytes. Recent events are ordered by cursor for stable pagination.
    let recentEvents = (db.prepare(`SELECT * FROM coordination_events WHERE ${scope.project_id !== undefined ? "project_id=?" : scope.canonical_project_root !== undefined ? "session_id IN (SELECT session_id FROM coordination_sessions WHERE project_id=coordination_events.project_id AND canonical_project_root=?)" : "1=1"}
      ORDER BY cursor DESC LIMIT ?`).all(...(scope.project_id !== undefined ? [scope.project_id, Math.min(50, maxRows)] : scope.canonical_project_root !== undefined ? [scope.canonical_project_root, Math.min(50, maxRows)] : [Math.min(50, maxRows)])) as Row[])
      .reverse().map(eventRow);
    const duplicates = duplicateGroups(db, projectIds, sessionIds, Math.min(20, maxRows));
    const snapshot: Row = {
      generated_at: timestamp,
      filter: { project_id: scope.project_id ?? null, canonical_project_root: scope.canonical_project_root ?? null },
      projects: projectRows,
      active_sessions: activeSessions,
      stale_sessions: staleSessions,
      tasks,
      blockers: activeSessions.filter((row) => Array.isArray(row["blockers"]) && (row["blockers"] as unknown[]).length > 0)
        .map((row) => ({ session_id: row["session_id"], project_id: row["project_id"], blockers: row["blockers"] })),
      recent_events: recentEvents,
      duplicate_tasks: duplicates,
      truncated: sessions.length >= maxRows || tasks.length >= maxRows,
    };
    let serialized = JSON.stringify(snapshot);
    const size = (): number => Buffer.byteLength(serialized, "utf8");
    while (size() > maxBytes && recentEvents.length > 0) {
      recentEvents = recentEvents.slice(1);
      snapshot["recent_events"] = recentEvents;
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    while (size() > maxBytes && tasks.length > 0) {
      tasks.pop();
      snapshot["tasks"] = tasks;
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    while (size() > maxBytes && duplicates.length > 0) {
      duplicates.pop();
      snapshot["duplicate_tasks"] = duplicates;
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    while (size() > maxBytes && staleSessions.length > 0) {
      staleSessions.pop();
      snapshot["stale_sessions"] = staleSessions;
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    while (size() > maxBytes && activeSessions.length > 0) {
      activeSessions.pop();
      snapshot["active_sessions"] = activeSessions;
      const activeIds = new Set(activeSessions.map((row) => row["session_id"]));
      snapshot["blockers"] = (snapshot["blockers"] as Row[]).filter((row) => activeIds.has(row["session_id"]));
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    while (size() > maxBytes && projectRows.length > 0) {
      projectRows.pop();
      snapshot["projects"] = projectRows;
      snapshot["truncated"] = true;
      serialized = JSON.stringify(snapshot);
    }
    if (size() > maxBytes) return fail("COORDINATION_SNAPSHOT_TOO_LARGE", "bounded snapshot cannot fit max_bytes", { max_bytes: maxBytes });
    return snapshot;
  }
}
