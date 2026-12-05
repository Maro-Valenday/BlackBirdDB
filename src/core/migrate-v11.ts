import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";
import { ensureCoordinationControlPlaneSchema } from "./coordination-schema.ts";

const LEGACY_EVENT_TYPES = [
  "SESSION_REGISTERED", "SESSION_HEARTBEAT", "SESSION_STATUS_CHANGED", "TASK_CREATED", "TASK_UPDATED",
  "TASK_COMPLETED", "TASK_BLOCKED", "TASK_FAILED", "SESSION_FINISHED", "SESSION_STALE", "COORDINATION_WARNING",
];
const WORKSPACE_EVENT_TYPES = [
  "TASK_STARTED", "FOCUS_CHANGED", "FILE_TOUCHED", "DISCOVERY", "DECISION", "TEST_RESULT", "BLOCKER",
  "HANDOFF", "TASK_COMPLETED", "CONFLICT",
];
const EVENT_TYPES = [...new Set([...LEGACY_EVENT_TYPES, ...WORKSPACE_EVENT_TYPES])];
const EVENT_TYPE_SQL = EVENT_TYPES.map((value) => `'${value}'`).join(",");

type Row = Record<string, unknown>;

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).map((row) => String(row.name ?? "")));
}

function addColumn(db: DatabaseSync, table: string, name: string, ddl: string): void {
  if (!columns(db, table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
}

function parsed(value: unknown): Record<string, unknown> {
  try {
    const result = JSON.parse(String(value ?? "{}")) as unknown;
    return result !== null && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
  } catch { return {}; }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function ensureProject(db: DatabaseSync, projectId: string, canonicalRoot: string | null, timestamp: string): void {
  const existing = db.prepare("SELECT canonical_project_root,repository_identity FROM coordination_projects WHERE project_id=?").get(projectId) as Row | undefined;
  // A project can be open in several linked worktrees. The project row keeps a
  // representative root; concrete roots remain on each session and event.
  if (existing !== undefined) return;
  db.prepare("INSERT INTO coordination_projects(project_id,declared_project,canonical_project_root,repository_identity,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(projectId, projectId, canonicalRoot ?? projectId, null, timestamp, timestamp);
}

function statusForPresence(value: string): string {
  if (value === "STALE") return "STALE";
  if (value === "ENDED") return "COMPLETED";
  return "ACTIVE";
}

function presenceVisibility(value: string): string {
  return value === "SESSION_PRIVATE" || value === "session" ? "SESSION_PRIVATE" : "PROJECT_SHARED";
}

function evidenceFor(eventType: string, payload: Record<string, unknown>): string {
  if (eventType === "TEST_RESULT") return "TEST_RESULT";
  if (payload.confidence === "CONFIRMED") return "INDEPENDENT_VERIFICATION";
  if (payload.confidence === "INTENT") return "AGENT_CLAIM";
  return "OBSERVED";
}

function collisionSafeDedupe(db: DatabaseSync, value: string, eventId: string): string {
  let candidate = value;
  let suffix = 0;
  while (db.prepare("SELECT 1 FROM coordination_events_v11 WHERE deduplication_key=?").get(candidate) !== undefined) {
    suffix += 1;
    candidate = `workspace:${eventId}:${suffix}:${value}`;
  }
  return candidate;
}

function collisionSafeEventId(db: DatabaseSync, value: string): string {
  let candidate = value;
  let suffix = 0;
  while (db.prepare("SELECT 1 FROM coordination_events_v11 WHERE event_id=?").get(candidate) !== undefined) {
    suffix += 1;
    candidate = `workspace:${value}:${suffix}`;
  }
  return candidate;
}

function rebuildEvents(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE coordination_events_v11 (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      source_event_id TEXT,
      project_id TEXT NOT NULL REFERENCES coordination_projects(project_id),
      workspace_id TEXT,
      root_key TEXT,
      branch TEXT,
      revision TEXT,
      session_id TEXT,
      task_id TEXT,
      agent_id TEXT,
      event_type TEXT NOT NULL CHECK(event_type IN (${EVENT_TYPE_SQL})),
      timestamp TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json) <= 131072),
      deduplication_key TEXT NOT NULL UNIQUE,
      source_dedupe_key TEXT,
      evidence_classification TEXT NOT NULL CHECK(evidence_classification IN ('AGENT_CLAIM','OBSERVED','TEST_RESULT','INDEPENDENT_VERIFICATION','SYSTEM_DERIVED')),
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      visibility TEXT NOT NULL DEFAULT 'PROJECT_SHARED',
      expires_at TEXT
    );
  `);
  const legacy = db.prepare("SELECT * FROM coordination_events ORDER BY cursor ASC").all() as Row[];
  const insert = db.prepare(`INSERT INTO coordination_events_v11(cursor,event_id,source_event_id,project_id,workspace_id,root_key,branch,revision,session_id,task_id,agent_id,event_type,timestamp,payload_json,deduplication_key,source_dedupe_key,evidence_classification,status,visibility,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of legacy) {
    insert.run(
      Number(row.cursor), String(row.event_id), null, String(row.project_id), null, null, null, null,
      row.session_id ?? null, row.task_id ?? null, null, String(row.event_type), String(row.timestamp), String(row.payload_json),
      String(row.deduplication_key), null, String(row.evidence_classification), "ACTIVE", "PROJECT_SHARED", null,
    );
  }
  const maxCursor = legacy.reduce((max, row) => Math.max(max, Number(row.cursor)), 0);
  const rich = db.prepare("SELECT * FROM bb_coordination_events ORDER BY created_at ASC,event_id ASC").all() as Row[];
  let cursor = maxCursor;
  for (const row of rich) {
    cursor += 1;
    ensureProject(db, String(row.project_id), null, String(row.created_at));
    const envelope = parsed(row.payload_json);
    const payload = parsed(envelope.payload);
    const sourceEventId = String(row.event_id);
    const eventId = collisionSafeEventId(db, sourceEventId);
    const sourceDedupe = String(row.dedupe_key);
    const dedupeScope = presenceVisibility(String(row.visibility ?? "workspace")) === "SESSION_PRIVATE"
      ? [row.workspace_id, row.project_id, row.root_key, row.session_id, sourceDedupe]
      : [row.workspace_id, row.project_id, sourceDedupe];
    const dedupe = collisionSafeDedupe(db, `workspace-v1:${JSON.stringify(dedupeScope)}`, eventId);
    const taskIds = Array.isArray(envelope.task_ids) ? envelope.task_ids : Array.isArray(payload.task_ids) ? payload.task_ids : [];
    const eventType = String(row.event_type);
    if (!EVENT_TYPES.includes(eventType)) throw new Error(`unsupported workspace event type during v11 migration: ${eventType}`);
    insert.run(
      cursor, eventId, sourceEventId, String(row.project_id), String(row.workspace_id), String(row.root_key), row.branch ?? null, row.revision ?? null,
      row.session_id ?? null, taskIds.length > 0 ? String(taskIds[0]) : null, row.agent_id ?? null, eventType, String(row.created_at), String(row.payload_json),
      dedupe, sourceDedupe, evidenceFor(eventType, envelope), String(row.status ?? "ACTIVE"), presenceVisibility(String(row.visibility ?? "workspace")), row.expires_at ?? null,
    );
  }
  db.exec("DROP TABLE coordination_events; ALTER TABLE coordination_events_v11 RENAME TO coordination_events;");
  db.exec(`
    CREATE INDEX idx_coordination_events_project_cursor ON coordination_events(project_id,cursor);
    CREATE INDEX idx_coordination_events_session_cursor ON coordination_events(session_id,cursor);
    CREATE INDEX idx_coordination_events_workspace_cursor ON coordination_events(workspace_id,project_id,cursor);
  `);
}

export const MIGRATION_V11: Migration = {
  version: 11,
  name: "unified_coordination_state",
  up(db: DatabaseSync): void {
    if (!hasTable(db, "bb_coordination_presence") || !hasTable(db, "bb_coordination_events")) {
      throw new Error("v11 requires the v10 workspace coordination schema");
    }
    // Some databases already recorded V10 before that migration also created
    // the legacy control-plane tables. Bootstrap those tables transactionally
    // here so every historically valid V10 file can reach the unified schema.
    ensureCoordinationControlPlaneSchema(db);
    if (hasTable(db, "coordination_claims") || hasTable(db, "coordination_handoffs")) {
      throw new Error("v11 target claim tables already exist");
    }
    for (const [name, ddl] of [
      ["workspace_id", "TEXT"], ["root_key", "TEXT"], ["branch", "TEXT"], ["revision", "TEXT"], ["working_directory", "TEXT"],
      ["agent_id", "TEXT"], ["presence_status", "TEXT CHECK(presence_status IN ('ACTIVE','IDLE','STALE','ENDED'))"],
      ["visibility", "TEXT NOT NULL DEFAULT 'PROJECT_SHARED' CHECK(visibility IN ('PROJECT_SHARED','SESSION_PRIVATE'))"],
      ["presence_payload_json", "TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(presence_payload_json) AND length(presence_payload_json)<=8192)"],
      ["presence_observed_at", "TEXT"], ["presence_expires_at", "TEXT"],
    ] as const) addColumn(db, "coordination_sessions", name, ddl);

    const richPresence = db.prepare("SELECT * FROM bb_coordination_presence ORDER BY observed_at ASC,presence_id ASC").all() as Row[];
    const seenSession = new Map<string, { project: string; root: string }>();
    for (const row of richPresence) {
      const session = String(row.session_id);
      const scope = { project: String(row.project_id), root: String(row.root_key) };
      const previous = seenSession.get(session);
      if (previous !== undefined) throw new Error(`session ${session} has multiple workspace presence rows`);
      seenSession.set(session, scope);
      const timestamp = String(row.observed_at ?? row.updated_at ?? new Date().toISOString());
      const expires = String(row.expires_at ?? timestamp);
      ensureProject(db, scope.project, text(row.canonical_root), timestamp);
      const existing = db.prepare("SELECT project_id,canonical_project_root,workspace_id,root_key FROM coordination_sessions WHERE session_id=?").get(session) as Row | undefined;
      const canonicalRoot = text(row.canonical_root);
      const existingRoot = text(existing?.canonical_project_root);
      const normalizeRoot = (value: string): string => {
        const normalized = value.replace(/\\/gu, "/").replace(/\/+$/u, "");
        return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
      };
      if (existing !== undefined && (String(existing.project_id) !== scope.project
        || (existing.workspace_id !== null && String(existing.workspace_id) !== String(row.workspace_id))
        || (existing.root_key !== null && String(existing.root_key) !== scope.root)
        || (canonicalRoot !== null && existingRoot !== null && normalizeRoot(existingRoot) !== normalizeRoot(canonicalRoot)))) {
        throw new Error(`session ${session} conflicts with an existing coordination session scope`);
      }
      if (existing === undefined) {
        db.prepare(`INSERT INTO coordination_sessions(session_id,project_id,canonical_project_root,repository_identity,declared_task,current_task_id,status,blockers_json,started_at,last_heartbeat,expires_at,generation,metadata_json,updated_at,workspace_id,root_key,branch,revision,working_directory,agent_id,presence_status,visibility,presence_payload_json,presence_observed_at,presence_expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(session, scope.project, canonicalRoot ?? scope.project, null, null, null, statusForPresence(String(row.status)), "[]", timestamp, timestamp, expires, 1, "{}", timestamp, row.workspace_id ?? null, row.root_key ?? null, row.branch ?? null, row.revision ?? null, row.working_directory ?? canonicalRoot ?? null, row.agent_id ?? session, String(row.status), presenceVisibility(String(row.visibility ?? "workspace")), String(row.payload_json ?? "{}"), timestamp, row.expires_at ?? null);
      } else {
        db.prepare("UPDATE coordination_sessions SET workspace_id=?,root_key=?,branch=?,revision=?,working_directory=?,agent_id=?,presence_status=?,visibility=?,presence_payload_json=?,presence_observed_at=?,presence_expires_at=?,updated_at=? WHERE session_id=?")
          .run(row.workspace_id ?? null, row.root_key ?? null, row.branch ?? null, row.revision ?? null, row.working_directory ?? canonicalRoot ?? null, row.agent_id ?? session, String(row.status), presenceVisibility(String(row.visibility ?? "workspace")), String(row.payload_json ?? "{}"), timestamp, row.expires_at ?? null, timestamp, session);
      }
    }

    const eventProjects = db.prepare("SELECT DISTINCT workspace_id,project_id FROM bb_coordination_events").all() as Row[];
    for (const row of eventProjects) {
      const root = db.prepare("SELECT canonical_root FROM bb_coordination_presence WHERE workspace_id=? AND project_id=? AND canonical_root IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
        .get(row.workspace_id, row.project_id) as Row | undefined;
      ensureProject(db, String(row.project_id), text(root?.canonical_root), new Date().toISOString());
    }
    rebuildEvents(db);
    db.exec("ALTER TABLE bb_coordination_claims RENAME TO coordination_claims; ALTER TABLE bb_coordination_handoffs RENAME TO coordination_handoffs;");
    db.exec("DROP TABLE bb_coordination_presence; DROP TABLE bb_coordination_sequences; DROP TABLE bb_coordination_events;");
  },
};

