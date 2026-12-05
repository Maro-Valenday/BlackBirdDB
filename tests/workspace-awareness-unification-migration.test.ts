import assert from "node:assert/strict";
import test from "node:test";
import { MIGRATIONS, migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";
import { MIGRATION_V11 } from "../src/core/migrate-v11.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function v10Store(path: string) {
  const store = openStore({ path, schemaCheck: "skip" });
  store.db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= 10)) {
    store.db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(store.db);
      store.db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)").run(migration.version, "t");
      store.db.exec("COMMIT");
    } catch (error) {
      store.db.exec("ROLLBACK");
      store.close();
      throw error;
    }
  }
  return store;
}

function runV11(db: ReturnType<typeof openStore>["db"]): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    MIGRATION_V11.up(db);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

test("v11 unifies rich presence and events into the legacy coordination tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v11-unification-"));
  const store = v10Store(join(dir, "db.sqlite"));
  try {
    store.db.exec("INSERT INTO coordination_projects(project_id,declared_project,canonical_project_root,created_at,updated_at) VALUES('p-legacy','legacy','C:/legacy','t','t')");
    store.db.exec("INSERT INTO coordination_sessions(session_id,project_id,canonical_project_root,status,started_at,last_heartbeat,expires_at,generation,metadata_json,updated_at) VALUES('legacy-session','p-legacy','C:/legacy','ACTIVE','t','t','t',1,'{}','t')");
    store.db.exec("INSERT INTO coordination_events(event_id,project_id,session_id,event_type,timestamp,payload_json,deduplication_key,evidence_classification) VALUES('legacy-event','p-legacy','legacy-session','SESSION_REGISTERED','t','{}','legacy-dedupe','AGENT_CLAIM')");
    store.db.exec("INSERT INTO bb_coordination_presence(presence_id,workspace_id,project_id,root_key,branch,revision,canonical_root,working_directory,session_id,agent_id,status,visibility,payload_json,observed_at,expires_at,created_at,updated_at) VALUES('presence-1','w-1','p-rich','root-1','main','r1','C:/rich','C:/rich','rich-session','agent-1','ACTIVE','PROJECT_SHARED','{\"focus\":\"migration\"}','t2','t3','t2','t2')");
    store.db.exec("INSERT INTO bb_coordination_presence(presence_id,workspace_id,project_id,root_key,branch,revision,canonical_root,working_directory,session_id,agent_id,status,visibility,payload_json,observed_at,expires_at,created_at,updated_at) VALUES('presence-2','w-1','p-rich','root-2','feature','r2','C:/worktree','C:/worktree','worktree-session','agent-2','IDLE','PROJECT_SHARED','{\"focus\":\"worktree\"}','t3','t4','t3','t3')");
    store.db.exec("INSERT INTO bb_coordination_events(event_id,workspace_id,project_id,root_key,branch,revision,sequence,session_id,agent_id,event_type,dedupe_key,status,visibility,payload_json,created_at,expires_at) VALUES('rich-event','w-1','p-rich','root-1','main','r1',1,'rich-session','agent-1','DISCOVERY','rich-dedupe','ACTIVE','PROJECT_SHARED','{\"payload\":{\"result\":\"found\"},\"confidence\":\"CONFIRMED\"}','t2','t3')");
    store.db.exec("INSERT INTO bb_coordination_events(event_id,workspace_id,project_id,root_key,branch,revision,sequence,session_id,agent_id,event_type,dedupe_key,status,visibility,payload_json,created_at,expires_at) VALUES('event-without-presence','w-1','p-event-only','root-e','main','r1',2,'event-only-session','agent-e','FOCUS_CHANGED','event-only-dedupe','ACTIVE','PROJECT_SHARED','{\"payload\":{\"focus\":\"event only\"}}','t4','t5')");
    store.db.exec("INSERT INTO bb_coordination_claims(claim_id,workspace_id,project_id,root_key,claim_key,session_id,agent_id,status,payload_json,created_at,updated_at) VALUES('claim-1','w-1','p-rich','root-1','claim-key','rich-session','agent-1','ACTIVE','{}','t2','t2')");
    store.db.exec("INSERT INTO bb_coordination_handoffs(handoff_id,workspace_id,project_id,root_key,from_session_id,from_agent_id,dedupe_key,status,payload_json,created_at,updated_at) VALUES('handoff-1','w-1','p-rich','root-1','rich-session','agent-1','handoff-key','OFFERED','{}','t2','t2')");
    const migration = migrate(store.db);
    assert.deepEqual(migration.applied, Array.from({ length: SCHEMA_VERSION - 10 }, (_, index) => index + 11));
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_sessions WHERE session_id='rich-session'").get()?.n), 1);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_sessions WHERE project_id='p-rich'").get()?.n), 2);
    const worktree = store.db.prepare("SELECT root_key,branch,presence_status FROM coordination_sessions WHERE session_id='worktree-session'").get() as Record<string, unknown>;
    assert.equal(worktree.root_key, "root-2");
    assert.equal(worktree.branch, "feature");
    assert.equal(worktree.presence_status, "IDLE");
    const legacyEvent = store.db.prepare("SELECT cursor,event_type FROM coordination_events WHERE event_id='legacy-event'").get() as Record<string, unknown>;
    const richEvent = store.db.prepare("SELECT cursor,event_type,source_event_id,source_dedupe_key,evidence_classification,workspace_id,root_key FROM coordination_events WHERE source_event_id='rich-event'").get() as Record<string, unknown>;
    assert.equal(legacyEvent.cursor, 1);
    assert.ok(Number(richEvent.cursor) > Number(legacyEvent.cursor));
    assert.equal(richEvent.event_type, "DISCOVERY");
    assert.equal(richEvent.evidence_classification, "INDEPENDENT_VERIFICATION");
    assert.equal(richEvent.workspace_id, "w-1");
    assert.equal(richEvent.root_key, "root-1");
    assert.equal(richEvent.source_dedupe_key, "rich-dedupe");
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_events WHERE source_event_id='event-without-presence'").get()?.n), 1);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_projects WHERE project_id='p-event-only'").get()?.n), 1);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_claims WHERE claim_id='claim-1'").get()?.n), 1);
    assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM coordination_handoffs WHERE handoff_id='handoff-1'").get()?.n), 1);
    for (const name of ["bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events"]) {
      assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name), undefined, name);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v11 fails closed and rolls back when a session spans multiple workspace roots", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v11-duplicate-session-"));
  const store = v10Store(join(dir, "db.sqlite"));
  try {
    for (const [id, rootKey] of [["presence-a", "root-a"], ["presence-b", "root-b"]]) {
      store.db.prepare(`INSERT INTO bb_coordination_presence(presence_id,workspace_id,project_id,root_key,canonical_root,working_directory,session_id,agent_id,status,visibility,payload_json,observed_at,created_at,updated_at) VALUES(?,'workspace','project',?,'C:/project','C:/project','duplicate-session',?,'ACTIVE','PROJECT_SHARED','{}','t','t','t')`)
        .run(id, rootKey, id);
    }
    assert.throws(() => runV11(store.db), /multiple workspace presence rows/u);
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_coordination_presence'").get() !== undefined, true);
    assert.equal(new Set((store.db.prepare("PRAGMA table_info(coordination_sessions)").all() as Array<{ name: string }>).map((column) => column.name)).has("workspace_id"), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v11 upgrades historical v10 files that only have the workspace coordination tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v11-historical-v10-"));
  const store = v10Store(join(dir, "db.sqlite"));
  try {
    store.db.exec("DROP TABLE coordination_tasks; DROP TABLE coordination_events; DROP TABLE coordination_sessions; DROP TABLE coordination_projects;");
    store.db.exec("INSERT INTO bb_coordination_presence(presence_id,workspace_id,project_id,root_key,canonical_root,working_directory,session_id,agent_id,status,visibility,payload_json,observed_at,created_at,updated_at) VALUES('legacy-presence','workspace','project','root','C:/project','C:/project','legacy-session','agent','ACTIVE','workspace','{}','t','t','t')");
    store.db.exec("INSERT INTO bb_coordination_events(event_id,workspace_id,project_id,root_key,sequence,session_id,agent_id,event_type,dedupe_key,status,visibility,payload_json,created_at) VALUES('legacy-event','workspace','project','root',1,'legacy-session','agent','DISCOVERY','legacy-dedupe','ACTIVE','workspace','{\"payload\":{\"result\":\"preserved\"},\"confidence\":\"CONFIRMED\"}','t')");

    runV11(store.db);

    const session = store.db.prepare("SELECT workspace_id,root_key,presence_status FROM coordination_sessions WHERE session_id='legacy-session'").get() as Record<string, unknown>;
    assert.equal(session.workspace_id, "workspace");
    assert.equal(session.root_key, "root");
    assert.equal(session.presence_status, "ACTIVE");
    const event = store.db.prepare("SELECT event_type,evidence_classification,source_event_id FROM coordination_events WHERE source_event_id='legacy-event'").get() as Record<string, unknown>;
    assert.equal(event.event_type, "DISCOVERY");
    assert.equal(event.evidence_classification, "INDEPENDENT_VERIFICATION");
    assert.equal(event.source_event_id, "legacy-event");
    for (const table of ["coordination_projects", "coordination_sessions", "coordination_tasks", "coordination_events", "coordination_claims", "coordination_handoffs"]) {
      assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
    }
    for (const table of ["bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events"]) {
      assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), undefined, table);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

