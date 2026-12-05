import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, relative as relativePath, resolve } from "node:path";

import { fail, withTransaction } from "./store.ts";

export type PresenceStatus = "ACTIVE" | "IDLE" | "STALE" | "ENDED";
export type EventVisibility = "PROJECT_SHARED" | "SESSION_PRIVATE";
export type HandoffStatus = "OFFERED" | "ACCEPTED" | "DECLINED" | "COMPLETED" | "RETURNED" | "EXPIRED";
export const WORKSPACE_EVENT_TYPES = [
  "TASK_STARTED", "FOCUS_CHANGED", "FILE_TOUCHED", "DISCOVERY", "DECISION",
  "TEST_RESULT", "BLOCKER", "HANDOFF", "TASK_COMPLETED", "CONFLICT",
] as const;

export interface WorkspaceIdentity {
  workspace_id: string;
  project_id: string;
  root_key: string;
  canonical_root: string;
  working_directory: string;
  project: string;
  branch?: string;
  revision?: string;
}

export interface PresenceInput {
  session_id: string;
  agent_id?: string;
  status?: PresenceStatus;
  ttl_ms?: number;
  metadata?: Record<string, unknown>;
  visibility?: EventVisibility;
  private_mode?: boolean;
}

export interface CoordinationEventInput {
  session_id?: string;
  agent_id?: string;
  event_type: string;
  visibility?: EventVisibility;
  payload?: Record<string, unknown>;
  source?: string;
  tool?: string;
  source_event_id?: string;
  tool_use_id?: string;
  dedup_key?: string;
  ttl_ms?: number;
  task_ids?: string[];
  file_refs?: string[];
  symbol_refs?: string[];
  provenance?: string;
  confidence?: "CONFIRMED" | "HYPOTHESIS" | "INTENT" | "UNMEASURED";
  evidence_refs?: string[];
  status?: "ACTIVE" | "RESOLVED" | "SUPERSEDED" | "CONTESTED";
}

export interface ClaimInput {
  session_id: string;
  agent_id?: string;
  task_id?: string;
  work_type?: string;
  reason?: string;
  scopes?: string[];
  paths?: string[];
  modules?: string[];
  symbols?: string[];
  ttl_ms?: number;
}

export interface HandoffInput {
  from_session: string;
  to_session?: string;
  task_id?: string;
  claim_id?: string;
  summary?: string;
  goal?: string;
  criteria?: string[];
  changed_files?: string[];
  investigation_ref?: string;
  evidence_refs?: string[];
  skill_refs?: string[];
  facts?: string[];
  hypotheses?: string[];
  disproved?: string[];
  checks?: string[];
  blockers?: string[];
  next_step?: string;
  constraints?: string[];
  ttl_ms?: number;
  dedup_key?: string;
}

const MAX_PAYLOAD = 16_384;
const MAX_PAYLOAD_STRING = 4_096;
const DEFAULT_OPERATIONAL_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_OPERATIONAL_EVENTS = 500;
const DEFAULT_EVENT_TTL_TYPES = WORKSPACE_EVENT_TYPES.filter((eventType) => eventType !== "DECISION");
const now = (): number => Date.now();
const iso = (value = now()): string => new Date(value).toISOString();
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

function text(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    fail("WORKSPACE_INVALID_INPUT", `${name} is invalid`);
  }
  return value;
}

function optionalText(value: unknown, name: string, max = 256): string | undefined {
  return value === undefined ? undefined : text(value, name, max);
}

function list(value: unknown, name: string, maxItems = 64, itemMax = 512): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) fail("WORKSPACE_INVALID_INPUT", `${name} is invalid`);
  return value.map((item, index) => text(item, `${name}[${index}]`, itemMax));
}

function boundedLease(value: number | undefined): number {
  if (value !== undefined && (!Number.isFinite(value) || !Number.isInteger(value))) {
    fail("WORKSPACE_INVALID_INPUT", "ttl_ms must be an integer");
  }
  return Math.max(1_000, Math.min(86_400_000, value ?? 30_000));
}

function pack(value: unknown, name: string, max = MAX_PAYLOAD): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value ?? {});
  } catch {
    fail("WORKSPACE_INVALID_INPUT", `${name} is not serializable`);
  }
  if (typeof serialized !== "string") fail("WORKSPACE_INVALID_INPUT", `${name} is not serializable`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    fail("WORKSPACE_INVALID_INPUT", `${name} is not valid JSON`);
  }
  validateCoordinationPayload(parsed, name);
  if (Buffer.byteLength(serialized, "utf8") > max) {
    fail("WORKSPACE_PAYLOAD_TOO_LARGE", `[WORKSPACE_PAYLOAD_TOO_LARGE] ${name} exceeds the bounded payload size`, { max_bytes: max, actual_bytes: Buffer.byteLength(serialized, "utf8") });
  }
  if (/["']?(?:api[_-]?key|access[_-]?token|password|authorization|client[_-]?secret|private[_-]?key|bearer|token|transcript)["']?\s*:/iu.test(serialized) || /(?:api[_-]?key|access[_-]?token|password|authorization|client[_-]?secret|private[_-]?key|bearer|token|secret)["']?\s*[:=]\s*["']?[^\s,}]{4,}/iu.test(serialized) || /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/iu.test(serialized) || /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|-----BEGIN [A-Z ]+-----/iu.test(serialized) || /https?:\/\//iu.test(serialized)) {
    fail("WORKSPACE_REDACTION", `[WORKSPACE_REDACTION] ${name} contains restricted data`);
  }
  return serialized;
}

const PRIVATE_PAYLOAD_KEY = /^(?:prompt|user_prompt|full_prompt|transcript|conversation|messages|tool_response|tool_output|full_response|private_content|private_data|file_content|source_content)$/iu;
const PRIVATE_PAYLOAD_MARKER = /(?:^|\n)\s*(?:system|user|assistant)\s*:\s|\b(?:full|conversation)\s+transcript\b|\btool\s+response\s*:/iu;

function validateCoordinationPayload(value: unknown, name: string, path = name): void {
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_PAYLOAD_STRING) {
      fail("WORKSPACE_PAYLOAD_TOO_LARGE", `[WORKSPACE_PAYLOAD_TOO_LARGE] ${path} exceeds the bounded string size`, { max_bytes: MAX_PAYLOAD_STRING, actual_bytes: Buffer.byteLength(value, "utf8") });
    }
    if (PRIVATE_PAYLOAD_MARKER.test(value)
      || /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/iu.test(value)
      || /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu.test(value)) {
      fail("WORKSPACE_REDACTION", `[WORKSPACE_REDACTION] ${path} contains unrestricted prompt, response or transcript content`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => validateCoordinationPayload(entry, name, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (PRIVATE_PAYLOAD_KEY.test(key)) {
        fail("WORKSPACE_REDACTION", `[WORKSPACE_REDACTION] ${path}.${key} is not permitted in shared coordination payloads`);
      }
      validateCoordinationPayload(entry, name, `${path}.${key}`);
    }
  }
}

function relativeScope(value: string): string {
  const segments = value.replace(/\\/gu, "/").split("/");
  if (isAbsolute(value) || /^[A-Za-z]:/u.test(value) || value.includes("\0") || segments.includes("..") || segments.some((segment, index) => segment === "" && index !== 0 && index !== segments.length - 1)) {
    fail("WORKSPACE_INVALID_SCOPE", "scope must be relative and cannot contain ..");
  }
  const canonicalSegments = segments.filter((segment) => segment !== "" && segment !== ".");
  const canonical = canonicalSegments.join("/");
  const normalized = process.platform === "win32" ? canonical.toLocaleLowerCase("en-US") : canonical;
  return normalized === "" ? "." : normalized;
}

function validateIdentity(identity: WorkspaceIdentity): void {
  text(identity.workspace_id, "workspace_id", 128);
  text(identity.project_id, "project_id", 128);
  text(identity.root_key, "root_key", 128);
  text(identity.project, "project", 256);
  // IDs are derived from the canonical root. Keep root_key overridable for
  // worktree-aware callers, but never accept a fabricated project namespace.
  const derived = deriveWorkspaceIdentity(identity.canonical_root, identity.project);
  const stable = (value: string): string => {
    const normalized = value.replace(/\\/gu, "/").replace(/\/+$/u, "");
    return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
  };
  if (derived.workspace_id !== identity.workspace_id
    || derived.project_id !== identity.project_id
    || stable(derived.canonical_root) !== stable(identity.canonical_root)) {
    fail("WORKSPACE_INVALID_INPUT", "identity does not match its canonical project root");
  }
  // Production identities use the 32-character hash emitted by
  // deriveWorkspaceIdentity. Reject a caller-supplied hash for a different
  // worktree: root_key participates in every private-row and lease predicate.
  // A few existing in-memory fixtures use human-readable synthetic root keys
  // (for example `root-a`) to model linked worktrees; those cannot alias a
  // persisted production identity and remain accepted for compatibility.
  if (identity.root_key !== derived.root_key && /^[0-9a-f]{32}$/iu.test(identity.root_key)) {
    fail("WORKSPACE_INVALID_INPUT", "identity root_key does not match its canonical worktree");
  }
}

function schema(db: DatabaseSync): void {
  const names = [
    "coordination_sessions",
    "coordination_events",
    "coordination_claims",
    "coordination_handoffs",
  ];
  const placeholders = names.map(() => "?").join(",");
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${placeholders})`).all(...names) as Array<{ name: string }>;
  const found = new Set(rows.map((row) => row.name));
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) fail("WORKSPACE_SCHEMA_MISSING", `v10 coordination schema is missing: ${missing.join(", ")}`, { missing });
}

function gitValue(root: string, args: string[]): string | undefined {
  try {
    const value = execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_500, killSignal: "SIGTERM", windowsHide: true }).trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Derive a stable repository identity while keeping the concrete worktree in root_key. */
export function deriveWorkspaceIdentity(root: string, project: string): WorkspaceIdentity {
  text(root, "root", 2_048);
  text(project, "project", 256);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(root));
  } catch {
    canonicalRoot = resolve(root);
  }
  const commonRaw = gitValue(canonicalRoot, ["rev-parse", "--git-common-dir"]);
  const commonRoot = commonRaw === undefined ? canonicalRoot : resolve(canonicalRoot, commonRaw);
  const worktreeRaw = gitValue(canonicalRoot, ["rev-parse", "--show-toplevel"]);
  const worktreeRoot = worktreeRaw === undefined ? canonicalRoot : realpathSync.native(resolve(worktreeRaw));
  const stable = (value: string): string => {
    const normalized = value.replace(/\\/gu, "/").replace(/\/+$/u, "");
    return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
  };
  let localIdentity = stable(canonicalRoot);
  if (commonRaw === undefined) {
    try {
      const stat = statSync(canonicalRoot, { bigint: true });
      if (stat.ino !== 0n) localIdentity = `${localIdentity}:fs:${stat.dev}:${stat.ino}`;
    } catch { /* retain the canonical path when the directory is unavailable */ }
  }
  const relativeSubproject = commonRaw === undefined
    ? "."
    : (() => {
      const value = relativePath(worktreeRoot, canonicalRoot).replace(/\\/gu, "/");
      return value === "" ? "." : value;
    })();
  // workspace_id identifies the repository coordination domain. The concrete
  // subproject is intentionally kept in project_id so one repository can host
  // isolated subprojects while all of its agents share presence awareness.
  const identityKey = commonRaw === undefined
    ? `path:${localIdentity}`
    : `git:${stable(commonRoot)}`;
  const projectKey = commonRaw === undefined
    ? identityKey
    : `git:git-common:${hash(stable(commonRoot))}\0root:${process.platform === "win32" ? relativeSubproject.toLocaleLowerCase("en-US") : relativeSubproject}`;
  const rootKey = hash(stable(worktreeRoot));
  return {
    workspace_id: hash(identityKey).slice(0, 32),
    // Keep the rich and legacy APIs on one namespace for the same canonical
    // root, while retaining distinct project ids for roots inside one repo.
    project_id: `prj_${hash(projectKey).slice(0, 40)}`,
    root_key: rootKey.slice(0, 32),
    canonical_root: canonicalRoot,
    working_directory: canonicalRoot,
    project,
    branch: gitValue(canonicalRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
    revision: gitValue(canonicalRoot, ["rev-parse", "HEAD"]),
  };
}

function cleanup(db: DatabaseSync, identity: WorkspaceIdentity, timestamp: string): void {
  const scope = [identity.workspace_id, identity.project_id];
  db.prepare("UPDATE coordination_sessions SET presence_status='STALE',status='STALE',updated_at=? WHERE workspace_id=? AND project_id=? AND presence_status IN ('ACTIVE','IDLE') AND presence_expires_at IS NOT NULL AND presence_expires_at<=?").run(timestamp, ...scope, timestamp);
  db.prepare("UPDATE coordination_claims SET status='EXPIRED',updated_at=? WHERE workspace_id=? AND project_id=? AND status='ACTIVE' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").run(timestamp, ...scope, timestamp);
  db.prepare("UPDATE coordination_events SET status='EXPIRED' WHERE workspace_id=? AND project_id=? AND status='ACTIVE' AND expires_at IS NOT NULL AND expires_at<=?").run(...scope, timestamp);
  db.prepare("UPDATE coordination_handoffs SET status='EXPIRED',updated_at=? WHERE workspace_id=? AND project_id=? AND status IN ('OFFERED','ACCEPTED') AND expires_at IS NOT NULL AND expires_at<=?").run(timestamp, ...scope, timestamp);
  // Event rows remain append-only. Expiry is represented by status so cursor
  // consumers can still observe the complete stream after operational TTLs.
  const cutoff = iso(Date.parse(timestamp) - 7 * 24 * 60 * 60 * 1000);
  // Legacy tasks retain an owner_session_id foreign key. Keep terminal
  // presence rows while any task still references them; task recovery must
  // remain auditable after the operational presence TTL expires.
  db.prepare("DELETE FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND presence_status IN ('STALE','ENDED') AND updated_at<? AND NOT EXISTS (SELECT 1 FROM coordination_tasks WHERE coordination_tasks.owner_session_id=coordination_sessions.session_id)").run(...scope, cutoff);
  db.prepare("DELETE FROM coordination_claims WHERE workspace_id=? AND project_id=? AND status IN ('EXPIRED','RELEASED') AND updated_at<?").run(...scope, cutoff);
  db.prepare("DELETE FROM coordination_handoffs WHERE workspace_id=? AND project_id=? AND status IN ('EXPIRED','DECLINED','COMPLETED','RETURNED') AND updated_at<? AND (json_extract(payload_json,'$.evidence_refs') IS NULL OR json_array_length(json_extract(payload_json,'$.evidence_refs'))=0)").run(...scope, cutoff);
}

function ensureProjectRow(db: DatabaseSync, identity: WorkspaceIdentity, timestamp: string): void {
  const commonRaw = gitValue(identity.canonical_root, ["rev-parse", "--git-common-dir"]);
  const repositoryRoot = commonRaw === undefined ? "" : resolve(identity.canonical_root, commonRaw).replace(/\\/gu, "/").replace(/\/+$/u, "");
  const repositoryKey = process.platform === "win32" ? repositoryRoot.toLocaleLowerCase("en-US") : repositoryRoot;
  const repositoryIdentity = commonRaw === undefined ? null : `git-common:${hash(repositoryKey)}`;
  db.prepare("INSERT OR IGNORE INTO coordination_projects(project_id,declared_project,canonical_project_root,repository_identity,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(identity.project_id, identity.project, identity.canonical_root.replace(/\\/gu, "/").toLocaleLowerCase(), repositoryIdentity, timestamp, timestamp);
}

function agentId(input: { agent_id?: string }, session: string): string {
  return input.agent_id === undefined ? session : text(input.agent_id, "agent_id");
}

function insertEventRow(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  input: { session_id: string; agent_id: string; event_type: string; dedup_key: string; source_event_id?: string; status: string; visibility: EventVisibility; payload_json: string; created_at: string; expires_at: string | null; project_dedupe?: boolean },
): Record<string, unknown> {
  // Shared source events are project-wide. A retry from another session or
  // worktree must not create a second operational row; private events remain
  // scoped to their originating session and visibility.
  const scopedDedupe = input.visibility === "PROJECT_SHARED" && input.project_dedupe === true
    ? hash(`shared\0${identity.workspace_id}\0${identity.project_id}\0${input.dedup_key}`)
    : hash(`private\0${identity.workspace_id}\0${identity.project_id}\0${identity.root_key}\0${input.session_id}\0${input.visibility}\0${input.dedup_key}`);
  const old = input.visibility === "PROJECT_SHARED" && input.project_dedupe === true
    ? db.prepare("SELECT event_id,cursor AS sequence FROM coordination_events WHERE workspace_id=? AND project_id=? AND deduplication_key=? AND visibility='PROJECT_SHARED' ORDER BY cursor DESC LIMIT 1")
      .get(identity.workspace_id, identity.project_id, scopedDedupe) as { event_id: string; sequence: number } | undefined
    : db.prepare("SELECT event_id,cursor AS sequence FROM coordination_events WHERE workspace_id=? AND project_id=? AND root_key=? AND source_dedupe_key=? AND session_id=? AND visibility=? ORDER BY cursor DESC LIMIT 1")
      .get(identity.workspace_id, identity.project_id, identity.root_key, input.dedup_key, input.session_id, input.visibility) as { event_id: string; sequence: number } | undefined;
  if (old !== undefined) return { event_id: old.event_id, seq: old.sequence, sequence: old.sequence, deduplicated: true };
  ensureProjectRow(db, identity, input.created_at);
  const eventId = randomUUID();
  const envelope = JSON.parse(input.payload_json) as { confidence?: string };
  const evidenceClass = input.event_type === "TEST_RESULT" ? "TEST_RESULT"
    : envelope.confidence === "CONFIRMED" ? "INDEPENDENT_VERIFICATION"
    : envelope.confidence === "INTENT" ? "AGENT_CLAIM"
    : "OBSERVED";
  db.prepare("INSERT INTO coordination_events(event_id,source_event_id,project_id,workspace_id,root_key,branch,revision,session_id,agent_id,event_type,timestamp,payload_json,deduplication_key,source_dedupe_key,evidence_classification,status,visibility,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(eventId, input.source_event_id ?? eventId, identity.project_id, identity.workspace_id, identity.root_key, identity.branch ?? null, identity.revision ?? null, input.session_id, input.agent_id, input.event_type, input.created_at, input.payload_json, scopedDedupe, input.dedup_key, evidenceClass, input.status, input.visibility, input.expires_at);
  const retainedTypes = WORKSPACE_EVENT_TYPES.filter((eventType) => eventType !== "DECISION");
  const placeholders = retainedTypes.map(() => "?").join(",");
  db.prepare(`DELETE FROM coordination_events WHERE cursor IN (
    SELECT cursor FROM (
      SELECT cursor,ROW_NUMBER() OVER (PARTITION BY event_type ORDER BY cursor DESC) AS event_rank
      FROM coordination_events
      WHERE workspace_id=? AND project_id=? AND event_type IN (${placeholders})
        AND COALESCE(json_extract(payload_json,'$.confidence'),'UNMEASURED') <> 'CONFIRMED'
        AND COALESCE(json_array_length(json_extract(payload_json,'$.evidence_refs')),0) = 0
    ) WHERE event_rank>?
  )`).run(identity.workspace_id, identity.project_id, ...retainedTypes, MAX_OPERATIONAL_EVENTS);
  const cursor = Number((db.prepare("SELECT cursor FROM coordination_events WHERE event_id=?").get(eventId) as { cursor: number }).cursor);
  const sequence = cursor;
  return { event_id: eventId, seq: sequence, sequence, deduplicated: false };
}

function appendSystemEvent(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  input: { session_id: string; event_type: typeof WORKSPACE_EVENT_TYPES[number]; dedup_key: string; payload: Record<string, unknown>; visibility?: EventVisibility; evidence_refs?: string[]; confidence?: "CONFIRMED" | "HYPOTHESIS" | "INTENT" | "UNMEASURED"; status?: "ACTIVE" | "RESOLVED" | "SUPERSEDED" | "CONTESTED" },
): Record<string, unknown> {
  const current = iso();
  return insertEventRow(db, identity, {
    session_id: input.session_id,
    agent_id: input.session_id,
    event_type: input.event_type,
    dedup_key: input.dedup_key,
    status: input.status ?? "ACTIVE",
    visibility: input.visibility ?? "PROJECT_SHARED",
    payload_json: pack({ payload: input.payload, provenance: "workspace-coordination", confidence: input.confidence ?? "UNMEASURED", evidence_refs: input.evidence_refs ?? [], status: input.status ?? "ACTIVE" }, "event"),
    created_at: current,
    expires_at: iso(now() + DEFAULT_OPERATIONAL_EVENT_TTL_MS),
  });
}

function presenceStatus(value: unknown): PresenceStatus {
  if (value === undefined) return "ACTIVE";
  if (value !== "ACTIVE" && value !== "IDLE" && value !== "STALE" && value !== "ENDED") fail("WORKSPACE_INVALID_INPUT", "invalid presence status");
  return value;
}

function sessionVisibility(db: DatabaseSync, identity: WorkspaceIdentity, sessionId: string): EventVisibility {
  const row = db.prepare("SELECT visibility FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=? ORDER BY updated_at DESC LIMIT 1")
    .get(identity.workspace_id, identity.project_id, identity.root_key, sessionId) as { visibility?: string } | undefined;
  return row?.visibility === "SESSION_PRIVATE" ? "SESSION_PRIVATE" : "PROJECT_SHARED";
}

function confirmedStatement(payloadJson: string): { statement: string; scope: string } | null {
  try {
    const value = JSON.parse(payloadJson) as { payload?: Record<string, unknown>; confidence?: string };
    if (value.confidence !== "CONFIRMED" || value.payload === null || typeof value.payload !== "object") return null;
    const payload = value.payload;
    const candidate = payload.decision ?? payload.result ?? payload.outcome ?? payload.summary;
    const rawScope = payload.scope ?? payload.applies_to;
    if (typeof candidate !== "string" || candidate.trim() === "" || typeof rawScope !== "string" || rawScope.trim() === "") return null;
    return { statement: candidate.trim(), scope: rawScope.trim().replace(/\\/gu, "/").toLocaleLowerCase() };
  } catch {
    return null;
  }
}

function recordDecisionConflicts(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  eventType: string,
  insertedEventId: string,
  insertedSessionId: string,
  insertedPayload: string,
): void {
  if (eventType !== "DECISION" && eventType !== "DISCOVERY") return;
  const statement = confirmedStatement(insertedPayload);
  if (statement === null) return;
  const rows = db.prepare("SELECT event_id,session_id,payload_json FROM coordination_events WHERE workspace_id=? AND project_id=? AND event_type=? AND visibility='PROJECT_SHARED' AND event_id<>? ORDER BY cursor DESC LIMIT 100")
    .all(identity.workspace_id, identity.project_id, eventType, insertedEventId) as Array<{ event_id: string; session_id: string; payload_json: string }>;
  for (const row of rows) {
    const other = confirmedStatement(row.payload_json);
    if (other === null || row.session_id === insertedSessionId || other.statement === statement.statement || other.scope !== statement.scope) continue;
    const pair = [insertedEventId, row.event_id].sort();
    appendSystemEvent(db, identity, {
      session_id: row.session_id,
      event_type: "CONFLICT",
      dedup_key: `decision-conflict:${hash(pair.join("\\0"))}`,
      payload: {
        conflict_type: "contradictory_confirmed_result",
        event_type: eventType,
        scope: statement.scope,
        event_ids: pair,
        statements: [statement.statement, other.statement],
      },
      confidence: "UNMEASURED",
      status: "CONTESTED",
    });
  }
}

export function registerPresence(db: DatabaseSync, identity: WorkspaceIdentity, input: PresenceInput): Record<string, unknown> {
  validateIdentity(identity);
  schema(db);
  const session = text(input.session_id, "session_id");
  const agent = agentId(input, session);
  const current = iso();
  const expires = iso(now() + boundedLease(input.ttl_ms));
  const presenceId = hash(`${identity.workspace_id}\0${identity.project_id}\0${identity.root_key}\0${session}\0${agent}`);
  const state = presenceStatus(input.status);
  const visibility = input.private_mode === true ? "SESSION_PRIVATE" : input.visibility ?? "PROJECT_SHARED";
  if (visibility !== "PROJECT_SHARED" && visibility !== "SESSION_PRIVATE") fail("WORKSPACE_INVALID_INPUT", "invalid visibility");
  const payload = pack(input.metadata, "metadata", 8_192);
  const result = withTransaction(db, () => {
    cleanup(db, identity, current);
    ensureProjectRow(db, identity, current);
    const legacyStatus = state === "ENDED" ? "COMPLETED" : "ACTIVE";
    const existing = db.prepare("SELECT project_id,workspace_id,root_key FROM coordination_sessions WHERE session_id=?").get(session) as { project_id: string; workspace_id: string | null; root_key: string | null } | undefined;
    if (existing !== undefined && (existing.project_id !== identity.project_id
      || (existing.workspace_id !== null && existing.workspace_id !== identity.workspace_id)
      || (existing.root_key !== null && existing.root_key !== identity.root_key))) {
      fail("WORKSPACE_SESSION_SCOPE_CONFLICT", "session is already registered to another project or worktree");
    }
    db.prepare("INSERT INTO coordination_sessions(session_id,project_id,canonical_project_root,repository_identity,declared_task,current_task_id,status,blockers_json,started_at,last_heartbeat,expires_at,generation,metadata_json,updated_at,workspace_id,root_key,branch,revision,working_directory,agent_id,presence_status,visibility,presence_payload_json,presence_observed_at,presence_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id,canonical_project_root=excluded.canonical_project_root,repository_identity=excluded.repository_identity,workspace_id=excluded.workspace_id,root_key=excluded.root_key,status=excluded.status,branch=excluded.branch,revision=excluded.revision,working_directory=excluded.working_directory,agent_id=excluded.agent_id,presence_status=excluded.presence_status,visibility=excluded.visibility,presence_payload_json=excluded.presence_payload_json,presence_observed_at=excluded.presence_observed_at,presence_expires_at=excluded.presence_expires_at,last_heartbeat=excluded.last_heartbeat,expires_at=excluded.expires_at,updated_at=excluded.updated_at")
      .run(session, identity.project_id, identity.canonical_root.replace(/\\/gu, "/").toLocaleLowerCase(), null, null, null, legacyStatus, "[]", current, current, expires, 1, "{}", current, identity.workspace_id, identity.root_key, identity.branch ?? null, identity.revision ?? null, identity.working_directory, agent, state, visibility, payload, current, expires);
    return { presence_id: presenceId, session_id: session, agent_id: agent, status: state, visibility, branch: identity.branch ?? null, revision: identity.revision ?? null, canonical_root: identity.canonical_root, working_directory: identity.working_directory, expires_at: expires };
  });
  return result;
}

export function touchPresence(db: DatabaseSync, identity: WorkspaceIdentity, sessionId: string, ttlMs = 30_000, preferredAgentId?: string, metadata?: Record<string, unknown>, visibility?: EventVisibility): Record<string, unknown> {
  validateIdentity(identity);
  schema(db);
  const session = text(sessionId, "session_id");
  const existing = db.prepare("SELECT agent_id,visibility,presence_payload_json AS payload_json FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=? ORDER BY updated_at DESC LIMIT 1").get(identity.workspace_id, identity.project_id, identity.root_key, session) as { agent_id?: string; visibility?: EventVisibility; payload_json?: string } | undefined;
  let prior: Record<string, unknown> = {};
  try { const parsed = JSON.parse(existing?.payload_json ?? "{}"); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) prior = parsed as Record<string, unknown>; } catch { /* replace malformed metadata */ }
  const nextVisibility = visibility ?? existing?.visibility;
  // Never carry a private focus/task payload into a project-shared row. The
  // caller must republish explicitly visible metadata after changing mode.
  const merged = existing?.visibility === "SESSION_PRIVATE" && nextVisibility === "PROJECT_SHARED"
    ? { ...(metadata ?? {}) }
    : { ...prior, ...(metadata ?? {}) };
  const input = {
    session_id: session,
    ...(preferredAgentId !== undefined ? { agent_id: preferredAgentId } : existing?.agent_id === undefined ? {} : { agent_id: existing.agent_id }),
    ...(nextVisibility === undefined ? {} : { visibility: nextVisibility }),
    ttl_ms: ttlMs,
    metadata: merged,
  };
  try {
    return registerPresence(db, identity, input);
  } catch (error) {
    // Existing presence payloads predate the current privacy/size checks and
    // may already be rejected when merged with a new state update. Drop only
    // that stale payload and retry with fresh metadata; registerPresence still
    // validates the fresh payload and therefore remains fail-closed.
    const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    if (code !== "WORKSPACE_REDACTION" && code !== "WORKSPACE_PAYLOAD_TOO_LARGE") throw error;
    return registerPresence(db, identity, { ...input, metadata: { ...(metadata ?? {}) } });
  }
}

export function endPresence(db: DatabaseSync, identity: WorkspaceIdentity, sessionId: string): void {
  validateIdentity(identity);
  schema(db);
  const session = text(sessionId, "session_id");
  withTransaction(db, () => db.prepare("UPDATE coordination_sessions SET presence_status='ENDED',status='COMPLETED',presence_observed_at=?,presence_expires_at=?,expires_at=?,updated_at=? WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=?").run(iso(), iso(), iso(), iso(), identity.workspace_id, identity.project_id, identity.root_key, session));
}

/**
 * Read presence for a project. Private rows are only returned when the caller
 * explicitly authenticates as the same session being requested. A target
 * session id by itself is not authorization to read that session's private
 * metadata.
 */
export function listPresence(db: DatabaseSync, identity: WorkspaceIdentity, sessionId?: string, callerSessionId?: string): Array<Record<string, unknown>> {
  validateIdentity(identity);
  schema(db);
  const session = sessionId === undefined ? undefined : text(sessionId, "session_id");
  const caller = callerSessionId === undefined ? undefined : text(callerSessionId, "caller_session_id");
  return withTransaction(db, () => {
    cleanup(db, identity, iso());
    const rows = session === undefined || caller !== session
      ? db.prepare("SELECT * FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND visibility='PROJECT_SHARED' ORDER BY presence_observed_at DESC").all(identity.workspace_id, identity.project_id)
      : db.prepare("SELECT * FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND (visibility='PROJECT_SHARED' OR (visibility='SESSION_PRIVATE' AND session_id=? AND root_key=?)) ORDER BY presence_observed_at DESC").all(identity.workspace_id, identity.project_id, session, identity.root_key);
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      status: row.presence_status,
      payload_json: row.presence_payload_json,
      observed_at: row.presence_observed_at,
      expires_at: row.presence_expires_at,
      canonical_root: row.canonical_project_root,
    }));
  });
}

export function publishCoordinationEvent(db: DatabaseSync, identity: WorkspaceIdentity, input: CoordinationEventInput): Record<string, unknown> {
  validateIdentity(identity);
  schema(db);
  const session = text(input.session_id ?? "system", "session_id");
  const agent = agentId(input, session);
  if (input.visibility !== undefined && input.visibility !== "PROJECT_SHARED" && input.visibility !== "SESSION_PRIVATE") fail("WORKSPACE_INVALID_INPUT", "invalid visibility");
  const privateMode = sessionVisibility(db, identity, session) === "SESSION_PRIVATE";
  // A private session may never publish a shared event.  An explicitly
  // private lifecycle event is also allowed from a shared session, which is
  // required for reference-only recovery observations and keeps them out of
  // the project feed without changing the session's normal visibility.
  const visibility: EventVisibility = privateMode || input.visibility === "SESSION_PRIVATE"
    ? "SESSION_PRIVATE"
    : input.visibility ?? "PROJECT_SHARED";
  const current = iso();
  const eventType = text(input.event_type, "event_type", 128);
  if (!(WORKSPACE_EVENT_TYPES as readonly string[]).includes(eventType)) fail("WORKSPACE_INVALID_INPUT", `unsupported workspace event type: ${eventType}`);
  const expires = input.ttl_ms === undefined
    ? (DEFAULT_EVENT_TTL_TYPES as readonly string[]).includes(eventType) ? iso(now() + DEFAULT_OPERATIONAL_EVENT_TTL_MS) : null
    : iso(now() + boundedLease(input.ttl_ms));
  const taskIds = list(input.task_ids, "task_ids", 32, 256);
  const fileRefs = list(input.file_refs, "file_refs", 64, 512).map(relativeScope);
  const symbolRefs = list(input.symbol_refs, "symbol_refs", 64, 512);
  const evidenceRefs = list(input.evidence_refs, "evidence_refs", 64, 512);
  const provenance = optionalText(input.provenance, "provenance", 512);
  const confidence = input.confidence ?? "UNMEASURED";
  if (!["CONFIRMED", "HYPOTHESIS", "INTENT", "UNMEASURED"].includes(confidence)) fail("WORKSPACE_INVALID_INPUT", "invalid confidence");
  if (confidence === "CONFIRMED" && (evidenceRefs.length === 0 || provenance === undefined)) fail("WORKSPACE_INVALID_INPUT", "confirmed events require provenance and at least one evidence reference");
  const status = input.status ?? "ACTIVE";
  if (!["ACTIVE", "RESOLVED", "SUPERSEDED", "CONTESTED"].includes(status)) fail("WORKSPACE_INVALID_INPUT", "invalid event status");
  const sourceEventId = input.source_event_id === undefined ? undefined : text(input.source_event_id, "source_event_id", 256);
  const toolUseId = input.tool_use_id === undefined ? undefined : text(input.tool_use_id, "tool_use_id", 256);
  // Retries from a host hook must converge even when the caller omits an
  // explicit deduplication key. Keep private events session-scoped in
  // insertEventRow, while shared events use this stable source identity.
  const dedupe = input.dedup_key === undefined
    ? (sourceEventId === undefined && toolUseId === undefined
      ? randomUUID()
      : `source:${hash(`${sourceEventId ?? ""}\0${toolUseId ?? ""}`).slice(0, 48)}`)
    : text(input.dedup_key, "dedup_key", 256);
  const payload = pack({ payload: input.payload, source: input.source, tool: input.tool, source_event_id: sourceEventId, tool_use_id: toolUseId, task_ids: taskIds, file_refs: fileRefs, symbol_refs: symbolRefs, provenance, confidence, evidence_refs: evidenceRefs, status }, "payload");
  return withTransaction(db, () => {
    cleanup(db, identity, current);
    ensureProjectRow(db, identity, current);
    const inserted = insertEventRow(db, identity, { session_id: session, agent_id: agent, event_type: eventType, dedup_key: dedupe, source_event_id: sourceEventId ?? toolUseId, status, visibility, payload_json: payload, created_at: current, expires_at: expires, project_dedupe: input.source !== undefined || input.tool !== undefined || sourceEventId !== undefined || toolUseId !== undefined });
    if (inserted.deduplicated !== true && visibility === "PROJECT_SHARED" && confidence === "CONFIRMED") {
      recordDecisionConflicts(db, identity, eventType, String(inserted.event_id), session, payload);
    }
    return inserted;
  });
}

export interface CoordinationEventListOptions {
  session_id?: string;
  caller_session_id?: string;
  after_sequence?: number;
  limit?: number;
  maxEvents?: number;
}

function boundedEventLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1) fail("WORKSPACE_INVALID_INPUT", "event limit must be a positive integer");
  return Math.min(500, value);
}

export function listCoordinationEvents(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  sessionOrOptions?: string | CoordinationEventListOptions,
  maxEvents?: number | CoordinationEventListOptions,
): Array<Record<string, unknown>> {
  validateIdentity(identity);
  schema(db);
  const options = typeof sessionOrOptions === "object" && sessionOrOptions !== null ? sessionOrOptions : undefined;
  const trailingOptions = typeof maxEvents === "object" && maxEvents !== null ? maxEvents : undefined;
  const sessionId = typeof sessionOrOptions === "string" ? sessionOrOptions : options?.session_id;
  const session = sessionId === undefined ? undefined : text(sessionId, "session_id");
  const callerSessionId = options?.caller_session_id ?? trailingOptions?.caller_session_id;
  const caller = callerSessionId === undefined ? undefined : text(callerSessionId, "caller_session_id");
  const afterSequence = options?.after_sequence ?? trailingOptions?.after_sequence;
  if (afterSequence !== undefined && (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) fail("WORKSPACE_INVALID_INPUT", "after_sequence must be a non-negative safe integer");
  const limit = boundedEventLimit(typeof maxEvents === "number" ? maxEvents : trailingOptions?.maxEvents ?? trailingOptions?.limit ?? options?.maxEvents ?? options?.limit);
  return withTransaction(db, () => {
    const current = iso();
    cleanup(db, identity, current);
    const shared = "(visibility='PROJECT_SHARED' OR visibility='workspace')";
    const active = "status IN ('ACTIVE','RESOLVED','CONTESTED') AND (expires_at IS NULL OR expires_at>?)";
    const cursorFilter = afterSequence === undefined ? "" : " AND cursor>?";
    const order = afterSequence === undefined ? (limit === undefined ? "ORDER BY cursor" : "ORDER BY cursor DESC LIMIT ?") : (limit === undefined ? "ORDER BY cursor" : "ORDER BY cursor LIMIT ?");
    const read = (sql: string, args: unknown[]): Array<Record<string, unknown>> => {
      const rows = db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
      return afterSequence !== undefined || limit === undefined ? rows : rows.reverse();
    };
    if (session === undefined || caller !== session) {
      return read(`SELECT *,cursor AS sequence,deduplication_key AS dedupe_key,timestamp AS created_at FROM coordination_events WHERE workspace_id=? AND project_id=? AND ${active} AND ${shared}${cursorFilter} ${order}`, [identity.workspace_id, identity.project_id, current, ...(afterSequence === undefined ? [] : [afterSequence]), ...(limit === undefined ? [] : [limit])]);
    }
    return read(`SELECT *,cursor AS sequence,deduplication_key AS dedupe_key,timestamp AS created_at FROM coordination_events WHERE workspace_id=? AND project_id=? AND ${active} AND (${shared} OR ((visibility='SESSION_PRIVATE' OR visibility='session') AND session_id=? AND root_key=?))${cursorFilter} ${order}`, [identity.workspace_id, identity.project_id, current, session, identity.root_key, ...(afterSequence === undefined ? [] : [afterSequence]), ...(limit === undefined ? [] : [limit])]);
  });
}

function scopesFor(input: ClaimInput): string[] {
  const values = [...list(input.scopes, "scopes"), ...list(input.paths, "paths"), ...list(input.modules, "modules"), ...list(input.symbols, "symbols")].map(relativeScope);
  const unique = [...new Set(values)].sort();
  if (unique.length === 0) fail("WORKSPACE_INVALID_SCOPE", "at least one scope is required");
  return unique;
}

function overlaps(left: string[], right: string[]): boolean {
  return left.some((a) => right.some((b) => a === "." || b === "." || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}

function conflictDedupKey(leftClaimId: string, rightClaimId: string): string {
  const pair = [leftClaimId, rightClaimId].sort().join(":");
  return `claim-conflict:${hash(pair)}`;
}

function claimScopes(payload: string): string[] {
  try {
    const value = JSON.parse(payload) as { scopes?: unknown };
    return list(value.scopes, "scopes").map(relativeScope);
  } catch {
    return [];
  }
}

export function acquireAdvisoryClaim(db: DatabaseSync, identity: WorkspaceIdentity, input: ClaimInput): Record<string, unknown> {
  validateIdentity(identity);
  schema(db);
  const session = text(input.session_id, "session_id");
  const agent = agentId(input, session);
  const scopes = scopesFor(input);
  const taskId = optionalText(input.task_id, "task_id", 256);
  const workType = optionalText(input.work_type, "work_type", 128);
  const reason = optionalText(input.reason, "reason", 2_000);
  const claimKey = hash(`${session}\0${taskId ?? ""}\0${scopes.join("\0")}`);
  const current = iso();
  const expires = iso(now() + boundedLease(input.ttl_ms));
  const visibility = sessionVisibility(db, identity, session);
  const payload = pack({ task_id: taskId, work_type: workType, reason, scopes }, "claim", 16_384);
  return withTransaction(db, () => {
    cleanup(db, identity, current);
  const existing = db.prepare("SELECT claim_id,status FROM coordination_claims WHERE workspace_id=? AND project_id=? AND root_key=? AND claim_key=?").get(identity.workspace_id, identity.project_id, identity.root_key, claimKey) as { claim_id: string; status: string } | undefined;
    const activeRows = db.prepare("SELECT claim_id,session_id,root_key,branch,revision,visibility,lease_expires_at,payload_json FROM coordination_claims WHERE workspace_id=? AND project_id=? AND status='ACTIVE'").all(identity.workspace_id, identity.project_id) as Array<{ claim_id: string; session_id: string; root_key: string; branch: string | null; revision: string | null; visibility: string; lease_expires_at: string | null; payload_json: string }>;
    const conflictRows = activeRows.filter((row) => row.session_id !== session && row.visibility !== "SESSION_PRIVATE" && overlaps(scopes, claimScopes(row.payload_json)));
    const conflicts = conflictRows.map((row) => {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(row.payload_json) as Record<string, unknown>; } catch { /* omit malformed claim details */ }
      return { claim_id: row.claim_id, session_id: row.session_id, root_key: row.root_key, branch: row.branch, revision: row.revision, lease_expires_at: row.lease_expires_at, task_id: payload.task_id ?? null, scopes: claimScopes(row.payload_json) };
    });
    const conflict = conflicts[0] ?? null;
    if (existing !== undefined) {
      db.prepare("UPDATE coordination_claims SET branch=?,revision=?,agent_id=?,status='ACTIVE',visibility=?,payload_json=?,lease_expires_at=?,updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND root_key=?").run(identity.branch ?? null, identity.revision ?? null, agent, visibility, payload, expires, current, existing.claim_id, identity.workspace_id, identity.project_id, identity.root_key);
      for (const other of conflictRows) appendSystemEvent(db, identity, { session_id: session, event_type: "CONFLICT", dedup_key: conflictDedupKey(existing.claim_id, other.claim_id), payload: { conflict_type: "claim_overlap", claim_ids: [existing.claim_id, other.claim_id], scopes }, visibility, confidence: "UNMEASURED", status: "CONTESTED" });
      return { claim_id: existing.claim_id, conflict, conflicts, expires_at: expires, deduplicated: existing.status === "ACTIVE" };
    }
    const claimId = randomUUID();
    db.prepare("INSERT INTO coordination_claims(claim_id,workspace_id,project_id,root_key,claim_key,branch,revision,session_id,agent_id,status,visibility,payload_json,lease_expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'ACTIVE',?,?,?,?,?)").run(claimId, identity.workspace_id, identity.project_id, identity.root_key, claimKey, identity.branch ?? null, identity.revision ?? null, session, agent, visibility, payload, expires, current, current);
    for (const other of conflictRows) appendSystemEvent(db, identity, { session_id: session, event_type: "CONFLICT", dedup_key: conflictDedupKey(claimId, other.claim_id), payload: { conflict_type: "claim_overlap", claim_ids: [claimId, other.claim_id], scopes }, visibility, confidence: "UNMEASURED", status: "CONTESTED" });
    return { claim_id: claimId, conflict, conflicts, expires_at: expires, deduplicated: false };
  });
}

export function renewAdvisoryClaim(db: DatabaseSync, identity: WorkspaceIdentity, claimId: string, sessionId: string, ttlMs = 30_000): boolean {
  validateIdentity(identity);
  schema(db);
  return withTransaction(db, () => db.prepare("UPDATE coordination_claims SET lease_expires_at=?,updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND root_key=? AND session_id=? AND status='ACTIVE'").run(iso(now() + boundedLease(ttlMs)), iso(), text(claimId, "claim_id"), identity.workspace_id, identity.project_id, identity.root_key, text(sessionId, "session_id")).changes > 0);
}

export function releaseAdvisoryClaim(db: DatabaseSync, identity: WorkspaceIdentity, claimId: string, sessionId: string, releaseReason?: string): boolean {
  validateIdentity(identity);
  schema(db);
  const reason = optionalText(releaseReason, "release_reason", 2_000);
  return withTransaction(db, () => {
    const current = iso();
    const id = text(claimId, "claim_id");
    const session = text(sessionId, "session_id");
    const row = db.prepare("SELECT payload_json FROM coordination_claims WHERE claim_id=? AND workspace_id=? AND project_id=? AND root_key=? AND session_id=? AND status='ACTIVE'")
      .get(id, identity.workspace_id, identity.project_id, identity.root_key, session) as { payload_json?: string } | undefined;
    if (row === undefined) return false;
    if (reason === undefined) {
      return db.prepare("UPDATE coordination_claims SET status='RELEASED',updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND root_key=? AND session_id=? AND status='ACTIVE'")
        .run(current, id, identity.workspace_id, identity.project_id, identity.root_key, session).changes > 0;
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.payload_json ?? "{}"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch { /* replace malformed operational payload with the release reason */ }
    payload.release_reason = reason;
    const packed = pack(payload, "claim", 16_384);
      return db.prepare("UPDATE coordination_claims SET status='RELEASED',payload_json=?,updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND root_key=? AND session_id=? AND status='ACTIVE'")
      .run(packed, current, id, identity.workspace_id, identity.project_id, identity.root_key, session).changes > 0;
  });
}

export function inspectAdvisoryClaims(db: DatabaseSync, identity: WorkspaceIdentity, sessionId?: string, callerSessionId?: string): Array<Record<string, unknown>> {
  validateIdentity(identity);
  schema(db);
  const session = sessionId === undefined ? undefined : text(sessionId, "session_id");
  const caller = callerSessionId === undefined ? undefined : text(callerSessionId, "caller_session_id");
  return withTransaction(db, () => {
    cleanup(db, identity, iso());
    if (session === undefined || caller !== session) {
      return db.prepare("SELECT * FROM coordination_claims WHERE workspace_id=? AND project_id=? AND status='ACTIVE' AND visibility IN ('PROJECT_SHARED','workspace')").all(identity.workspace_id, identity.project_id) as Array<Record<string, unknown>>;
    }
    return db.prepare("SELECT * FROM coordination_claims WHERE workspace_id=? AND project_id=? AND status='ACTIVE' AND (visibility IN ('PROJECT_SHARED','workspace') OR (visibility='SESSION_PRIVATE' AND session_id=? AND root_key=?))").all(identity.workspace_id, identity.project_id, session, identity.root_key) as Array<Record<string, unknown>>;
  });
}

export function advisoryConflicts(db: DatabaseSync, identity: WorkspaceIdentity, sessionId?: string, callerSessionId?: string): Array<Record<string, unknown>> {
  const claims = inspectAdvisoryClaims(db, identity, sessionId, callerSessionId);
  return claims.map((claim) => {
    const scopes = claimScopes(String(claim.payload_json ?? "{}"));
    const conflicts = claims.filter((other) => other.claim_id !== claim.claim_id && overlaps(scopes, claimScopes(String(other.payload_json ?? "{}")))).map((other) => ({ claim_id: other.claim_id, session_id: other.session_id, root_key: other.root_key }));
    return { ...claim, conflicts };
  }).filter((claim) => Array.isArray(claim.conflicts) && claim.conflicts.length > 0);
}

export function expireAdvisoryClaims(db: DatabaseSync, identity: WorkspaceIdentity): number {
  validateIdentity(identity);
  schema(db);
  return withTransaction(db, () => {
    const current = iso();
    return Number(db.prepare("UPDATE coordination_claims SET status='EXPIRED',updated_at=? WHERE workspace_id=? AND project_id=? AND status='ACTIVE' AND lease_expires_at<?").run(current, identity.workspace_id, identity.project_id, current).changes);
  });
}

/** Remove old terminal coordination rows while retaining durable BBDB evidence. */
export function pruneCoordinationHistory(db: DatabaseSync, identity: WorkspaceIdentity, retentionMs = 7 * 24 * 60 * 60 * 1000): number {
  validateIdentity(identity);
  schema(db);
  if (!Number.isFinite(retentionMs) || retentionMs < 60_000) fail("WORKSPACE_INVALID_INPUT", "retention_ms must be at least one minute");
  return withTransaction(db, () => {
    const cutoff = iso(now() - Math.min(retentionMs, 365 * 24 * 60 * 60 * 1000));
    const events = db.prepare("DELETE FROM coordination_events WHERE workspace_id=? AND project_id=? AND status='EXPIRED' AND timestamp<? AND (json_extract(payload_json,'$.evidence_refs') IS NULL OR json_array_length(json_extract(payload_json,'$.evidence_refs'))=0)").run(identity.workspace_id, identity.project_id, cutoff).changes;
    const handoffs = db.prepare("DELETE FROM coordination_handoffs WHERE workspace_id=? AND project_id=? AND status IN ('EXPIRED','DECLINED','COMPLETED','RETURNED') AND updated_at<? AND (json_extract(payload_json,'$.evidence_refs') IS NULL OR json_array_length(json_extract(payload_json,'$.evidence_refs'))=0)").run(identity.workspace_id, identity.project_id, cutoff).changes;
    return Number(events) + Number(handoffs);
  });
}

function handoffPayload(input: HandoffInput): Record<string, unknown> {
  return {
    task_id: input.task_id,
    claim_id: input.claim_id,
    summary: optionalText(input.summary, "summary", 4_000),
    goal: optionalText(input.goal, "goal", 4_000),
    criteria: list(input.criteria, "criteria", 32, 2_000),
    changed_files: list(input.changed_files, "changed_files", 64, 500),
    investigation_ref: optionalText(input.investigation_ref, "investigation_ref", 256),
    evidence_refs: list(input.evidence_refs, "evidence_refs", 64, 512),
    skill_refs: list(input.skill_refs, "skill_refs", 32, 256),
    facts: list(input.facts, "facts", 32, 2_000),
    hypotheses: list(input.hypotheses, "hypotheses", 32, 2_000),
    disproved: list(input.disproved, "disproved", 32, 2_000),
    checks: list(input.checks, "checks", 32, 2_000),
    blockers: list(input.blockers, "blockers", 32, 2_000),
    next_step: optionalText(input.next_step, "next_step", 2_000),
    constraints: list(input.constraints, "constraints", 32, 2_000),
  };
}

function isProjectBroadcastHandoff(payloadJson: string): boolean {
  try {
    const payload = JSON.parse(payloadJson) as { project_broadcast?: unknown };
    return payload.project_broadcast === true;
  } catch {
    return false;
  }
}

export function offerHandoff(db: DatabaseSync, identity: WorkspaceIdentity, input: HandoffInput): Record<string, unknown> {
  validateIdentity(identity);
  schema(db);
  const from = text(input.from_session, "from_session");
  const to = optionalText(input.to_session, "to_session", 256) ?? null;
  const current = iso();
  const expires = iso(now() + (input.ttl_ms === undefined ? DEFAULT_OPERATIONAL_EVENT_TTL_MS : boundedLease(input.ttl_ms)));
  const dedupe = input.dedup_key === undefined ? randomUUID() : text(input.dedup_key, "dedup_key", 256);
  const handoff = handoffPayload(input);
  return withTransaction(db, () => {
    cleanup(db, identity, current);
    const sourcePresence = db.prepare("SELECT visibility FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=? AND presence_status IN ('ACTIVE','IDLE') AND (presence_expires_at IS NULL OR presence_expires_at>?) LIMIT 1")
      .get(identity.workspace_id, identity.project_id, identity.root_key, from, current) as { visibility?: string } | undefined;
    // Legacy coordination sessions share the v10 primary schema. Accept an
    // active legacy row as the same authenticated presence so maintenance
    // callers that predate the rich presence hook can hand off safely.
    const legacyPresence = sourcePresence === undefined
      ? db.prepare("SELECT 1 FROM coordination_sessions WHERE project_id=? AND session_id=? AND status IN ('ACTIVE','BLOCKED') AND expires_at>? LIMIT 1")
        .get(identity.project_id, from, current)
      : undefined;
    if (sourcePresence === undefined && legacyPresence === undefined) fail("WORKSPACE_SESSION_NOT_ACTIVE", "handoff source session is not active in this worktree");
    const visibility: EventVisibility = sourcePresence?.visibility === "SESSION_PRIVATE" ? "SESSION_PRIVATE" : "PROJECT_SHARED";
    if (visibility === "SESSION_PRIVATE" && to === null) {
      fail("WORKSPACE_PRIVATE_HANDOFF_REQUIRES_TARGET", "private sessions must target a specific recipient for handoff");
    }
    const payload = pack({ ...handoff, project_broadcast: to === null && visibility === "PROJECT_SHARED" }, "handoff");
    const previous = db.prepare("SELECT handoff_id,status FROM coordination_handoffs WHERE workspace_id=? AND project_id=? AND root_key=? AND dedupe_key=?").get(identity.workspace_id, identity.project_id, identity.root_key, dedupe) as { handoff_id: string; status: string } | undefined;
    if (previous !== undefined) return { handoff_id: previous.handoff_id, status: previous.status, deduplicated: true };
    const handoffId = randomUUID();
    db.prepare("INSERT INTO coordination_handoffs(handoff_id,workspace_id,project_id,root_key,branch,revision,from_session_id,from_agent_id,to_session_id,to_agent_id,dedupe_key,status,visibility,payload_json,version,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'OFFERED',?,?,1,?,?,?)").run(handoffId, identity.workspace_id, identity.project_id, identity.root_key, identity.branch ?? null, identity.revision ?? null, from, from, to, to, dedupe, visibility, payload, current, current, expires);
    const payloadValue = JSON.parse(payload) as Record<string, unknown>;
    const broadcast = to === null && visibility === "PROJECT_SHARED";
    appendSystemEvent(db, identity, { session_id: from, event_type: "HANDOFF", dedup_key: `handoff:${handoffId}:OFFERED`, visibility: broadcast ? "PROJECT_SHARED" : "SESSION_PRIVATE", payload: broadcast
      ? { handoff_id: handoffId, status: "OFFERED", task_id: payloadValue.task_id ?? null, summary: payloadValue.summary ?? null, next_step: payloadValue.next_step ?? null }
      : { handoff_id: handoffId, status: "OFFERED" }, confidence: "INTENT" });
    return { handoff_id: handoffId, status: "OFFERED", version: 1, expires_at: expires, deduplicated: false };
  });
}

export function listHandoffs(db: DatabaseSync, identity: WorkspaceIdentity, sessionId?: string): Array<Record<string, unknown>> {
  validateIdentity(identity);
  schema(db);
  const session = sessionId === undefined ? undefined : text(sessionId, "session_id");
  return withTransaction(db, () => {
    cleanup(db, identity, iso());
    if (session === undefined) {
      return db.prepare("SELECT * FROM coordination_handoffs WHERE workspace_id=? AND project_id=? AND visibility='PROJECT_SHARED' AND (to_session_id IS NULL OR json_extract(payload_json,'$.project_broadcast')=1) ORDER BY created_at DESC").all(identity.workspace_id, identity.project_id) as Array<Record<string, unknown>>;
    }
    return db.prepare("SELECT * FROM coordination_handoffs WHERE workspace_id=? AND project_id=? AND ((visibility='PROJECT_SHARED' AND (to_session_id IS NULL OR json_extract(payload_json,'$.project_broadcast')=1)) OR from_session_id=? OR to_session_id=?) ORDER BY created_at DESC")
      .all(identity.workspace_id, identity.project_id, session, session) as Array<Record<string, unknown>>;
  });
}

function transitionHandoff(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  handoffId: string,
  sessionId: string,
  target: HandoffStatus,
  allowed: HandoffStatus[],
  owner: "either" | "recipient" = "either",
): boolean {
  const id = text(handoffId, "handoff_id");
  const session = text(sessionId, "session_id");
  return withTransaction(db, () => {
    const current = iso();
    cleanup(db, identity, current);
    const ownerPredicate = owner === "recipient" ? "to_session_id=?" : "(from_session_id=? OR to_session_id=?)";
    const ownerArguments = owner === "recipient" ? [session] : [session, session];
    const row = db.prepare(`SELECT visibility,to_session_id,payload_json FROM coordination_handoffs WHERE handoff_id=? AND workspace_id=? AND project_id=? AND (${allowed.map(() => "status=?").join(" OR ")}) AND ${ownerPredicate}`)
      .get(id, identity.workspace_id, identity.project_id, ...allowed, ...ownerArguments) as { visibility?: string; to_session_id?: string | null; payload_json: string } | undefined;
    if (row === undefined) return false;
    const changed = db.prepare(`UPDATE coordination_handoffs SET status=?,version=version+1,updated_at=? WHERE handoff_id=? AND workspace_id=? AND project_id=? AND (${allowed.map(() => "status=?").join(" OR ")}) AND ${ownerPredicate}`)
      .run(target, current, id, identity.workspace_id, identity.project_id, ...allowed, ...ownerArguments).changes > 0;
    if (changed) {
      const version = Number((db.prepare("SELECT version FROM coordination_handoffs WHERE handoff_id=?").get(id) as { version?: number } | undefined)?.version ?? 1);
      const eventVisibility: EventVisibility = isProjectBroadcastHandoff(row.payload_json) ? "PROJECT_SHARED" : row.to_session_id === null ? row.visibility as EventVisibility : "SESSION_PRIVATE";
      appendSystemEvent(db, identity, { session_id: session, event_type: "HANDOFF", dedup_key: `handoff:${id}:${target}:v${version}`, visibility: eventVisibility, payload: { handoff_id: id, status: target, version }, confidence: "UNMEASURED" });
    }
    return changed;
  });
}

export function acceptHandoff(db: DatabaseSync, identity: WorkspaceIdentity, handoffId: string, sessionId: string): boolean {
  validateIdentity(identity);
  schema(db);
  const id = text(handoffId, "handoff_id");
  const session = text(sessionId, "session_id");
  return withTransaction(db, () => {
    const current = iso();
    cleanup(db, identity, current);
    const row = db.prepare("SELECT from_session_id,to_session_id,payload_json,visibility FROM coordination_handoffs WHERE handoff_id=? AND workspace_id=? AND project_id=? AND status='OFFERED'").get(id, identity.workspace_id, identity.project_id) as { from_session_id: string; to_session_id: string | null; payload_json: string; visibility: string } | undefined;
    if (row === undefined || row.from_session_id === session || (row.to_session_id !== null && row.to_session_id !== session)) return false;
    // Handoff acceptance transfers advisory ownership, so the target must be
    // a live presence in this project even for an untargeted offer.
    const targetPresence = db.prepare("SELECT 1 FROM coordination_sessions WHERE workspace_id=? AND project_id=? AND session_id=? AND presence_status IN ('ACTIVE','IDLE') AND (presence_expires_at IS NULL OR presence_expires_at>?) LIMIT 1").get(identity.workspace_id, identity.project_id, session, current);
    if (targetPresence === undefined) return false;
    let claimId: string | undefined;
    try { claimId = (JSON.parse(row.payload_json) as { claim_id?: string }).claim_id; } catch { claimId = undefined; }
    if (claimId !== undefined) {
      const claim = db.prepare("SELECT payload_json FROM coordination_claims WHERE claim_id=? AND workspace_id=? AND project_id=? AND session_id=? AND status='ACTIVE'")
        .get(claimId, identity.workspace_id, identity.project_id, row.from_session_id) as { payload_json: string } | undefined;
      if (claim === undefined) return false;
      let claimPayload: Record<string, unknown> = {};
      try { const parsed = JSON.parse(claim.payload_json); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) claimPayload = parsed as Record<string, unknown>; } catch { /* malformed claims are not transferable */ }
      const taskId = typeof claimPayload.task_id === "string" ? claimPayload.task_id : "";
      const nextClaimKey = hash(`${session}\0${taskId}\0${claimScopes(claim.payload_json).join("\0")}`);
      const duplicate = db.prepare("SELECT claim_id FROM coordination_claims WHERE workspace_id=? AND project_id=? AND root_key=? AND claim_key=? AND status='ACTIVE' AND claim_id<>?")
        .get(identity.workspace_id, identity.project_id, identity.root_key, nextClaimKey, claimId) as { claim_id: string } | undefined;
      if (duplicate !== undefined) {
        db.prepare("UPDATE coordination_claims SET status='RELEASED',updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND session_id=? AND status='ACTIVE'")
          .run(current, duplicate.claim_id, identity.workspace_id, identity.project_id, session);
      }
      const transferred = db.prepare("UPDATE coordination_claims SET session_id=?,agent_id=?,claim_key=?,root_key=?,branch=?,revision=?,updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND session_id=? AND status='ACTIVE'")
        .run(session, session, nextClaimKey, identity.root_key, identity.branch ?? null, identity.revision ?? null, current, claimId, identity.workspace_id, identity.project_id, row.from_session_id);
      if (transferred.changes === 0) return false;
    }
    const accepted = db.prepare("UPDATE coordination_handoffs SET to_session_id=?,to_agent_id=?,status='ACCEPTED',version=version+1,updated_at=? WHERE handoff_id=? AND workspace_id=? AND project_id=? AND status='OFFERED'").run(session, session, current, id, identity.workspace_id, identity.project_id).changes > 0;
    if (accepted) {
      const version = Number((db.prepare("SELECT version FROM coordination_handoffs WHERE handoff_id=?").get(id) as { version?: number } | undefined)?.version ?? 1);
      const eventVisibility: EventVisibility = isProjectBroadcastHandoff(row.payload_json) ? "PROJECT_SHARED" : row.to_session_id === null ? row.visibility as EventVisibility : "SESSION_PRIVATE";
      appendSystemEvent(db, identity, { session_id: session, event_type: "HANDOFF", dedup_key: `handoff:${id}:ACCEPTED:v${version}`, visibility: eventVisibility, payload: { handoff_id: id, status: "ACCEPTED", version, from_session_id: row.from_session_id, to_session_id: session }, confidence: "UNMEASURED" });
    }
    return accepted;
  });
}

export function declineHandoff(db: DatabaseSync, identity: WorkspaceIdentity, handoffId: string, sessionId: string): boolean {
  validateIdentity(identity);
  schema(db);
  return transitionHandoff(db, identity, handoffId, sessionId, "DECLINED", ["OFFERED"]);
}

export function completeHandoff(db: DatabaseSync, identity: WorkspaceIdentity, handoffId: string, sessionId: string): boolean {
  validateIdentity(identity);
  schema(db);
  return transitionHandoff(db, identity, handoffId, sessionId, "COMPLETED", ["ACCEPTED"], "recipient");
}

export function returnHandoff(db: DatabaseSync, identity: WorkspaceIdentity, handoffId: string, sessionId: string): boolean {
  validateIdentity(identity);
  schema(db);
  const id = text(handoffId, "handoff_id");
  const session = text(sessionId, "session_id");
  return withTransaction(db, () => {
    const current = iso();
    cleanup(db, identity, current);
    const row = db.prepare("SELECT from_session_id,to_session_id,root_key,branch,revision,payload_json,visibility FROM coordination_handoffs WHERE handoff_id=? AND workspace_id=? AND project_id=? AND status='ACCEPTED'").get(id, identity.workspace_id, identity.project_id) as { from_session_id: string; to_session_id: string | null; root_key: string; branch: string | null; revision: string | null; payload_json: string; visibility: string } | undefined;
    if (row === undefined || row.to_session_id !== session) return false;
    let claimId: string | undefined;
    try { claimId = (JSON.parse(row.payload_json) as { claim_id?: string }).claim_id; } catch { claimId = undefined; }
    if (claimId !== undefined) {
      const restored = db.prepare("UPDATE coordination_claims SET session_id=?,agent_id=?,root_key=?,branch=?,revision=?,updated_at=? WHERE claim_id=? AND workspace_id=? AND project_id=? AND session_id=? AND status='ACTIVE'").run(row.from_session_id, row.from_session_id, row.root_key, row.branch, row.revision, current, claimId, identity.workspace_id, identity.project_id, session);
      if (restored.changes === 0) return false;
    }
    const returned = db.prepare("UPDATE coordination_handoffs SET status='RETURNED',version=version+1,updated_at=? WHERE handoff_id=? AND workspace_id=? AND project_id=? AND status='ACCEPTED'").run(current, id, identity.workspace_id, identity.project_id).changes > 0;
    if (returned) {
      const version = Number((db.prepare("SELECT version FROM coordination_handoffs WHERE handoff_id=?").get(id) as { version?: number } | undefined)?.version ?? 1);
      const eventVisibility: EventVisibility = isProjectBroadcastHandoff(row.payload_json) ? "PROJECT_SHARED" : "SESSION_PRIVATE";
      appendSystemEvent(db, identity, { session_id: session, event_type: "HANDOFF", dedup_key: `handoff:${id}:RETURNED:v${version}`, visibility: eventVisibility, payload: { handoff_id: id, status: "RETURNED", version, from_session_id: row.from_session_id, to_session_id: session }, confidence: "UNMEASURED" });
    }
    return returned;
  });
}
