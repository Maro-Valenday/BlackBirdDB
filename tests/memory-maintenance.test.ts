import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { auditDatabase, formatMaintenanceMarkdown, maintenanceRecommendations } from "../src/core/maintenance.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { recordExperienceBrainObservation, recordExperienceBrainOutcome, recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { BlackBirdError, migrate, openStore } from "../src/core/store.ts";
import { contentHash } from "../src/core/text.ts";
import { prepareReadOnlySnapshotInput, readonlySqliteUrl } from "../src/core/read-only-snapshot.ts";
import { publishBrainOutcomeMemoryExchange, publishResolvedInvestigationMemoryExchange } from "../src/core/memory-maintenance-commands.ts";
import { BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { MemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";

const MAINTENANCE_CLI = fileURLToPath(new URL("../scripts/memory-maintenance.ts", import.meta.url));

interface Fixture {
  dir: string;
  dbPath: string;
}

function fixture(label: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `bbdb-maintenance-test-${label}-`));
  const dbPath = join(dir, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try {
    migrate(store.db);
    new MemoryAcquisitionLedger(store.db);
    new BaeMemoryOutbox(store.db);
  } finally {
    store.close();
  }
  return { dir, dbPath };
}

function cleanup(fx: Fixture): void {
  rmSync(fx.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
}

function recordId(n: number): string {
  return `rec_${n.toString(16).padStart(16, "0")}`;
}

function insertRecord(dbPath: string, input: { id: string; title: string; body: string; project?: string; kind?: string; status?: string; meta?: Record<string, unknown> }): void {
  const db = new DatabaseSync(dbPath);
  const kind = input.kind ?? "fact";
  const project = input.project ?? "maintenance-test";
  const status = input.status ?? "UNPROVEN";
  const meta = input.meta ?? {};
  const hash = contentHash({ kind, project, session_id: null, title: input.title, body: input.body, meta, status, stability: "normal" });
  db.prepare(
    `INSERT INTO records
      (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(input.id, kind, project, null, input.title, input.body, JSON.stringify(meta), status, null, null, hash, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "normal", null);
  db.close();
}

function insertMeta(dbPath: string, recordId: string, lifecycleStatus = "ACTIVE"): void {
  const db = new DatabaseSync(dbPath);
  db.prepare(
    `INSERT INTO record_meta
      (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(recordId, null, null, null, 0.5, 0.5, lifecycleStatus, "L1", recordId, recordId);
  db.close();
}

function insertProvenance(dbPath: string, recordId: string, sourceRef: string | null): void {
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength) VALUES(?,?,?,?,?)").run(recordId, "file", sourceRef, "2026-01-01T00:00:00.000Z", 0.75);
  db.close();
}

function fileHashes(dbPath: string): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    result[path] = existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
  }
  return result;
}

function code(error: unknown): string {
  assert.ok(error instanceof BlackBirdError, `expected BlackBirdError, got ${String(error)}`);
  return error.code;
}

test("maintenance brain outcomes publish accepted Experience results through the durable outbox", (t) => {
  const fx = fixture("brain-outcome-exchange");
  t.after(() => cleanup(fx));
  const root = join(fx.dir, "project");
  mkdirSync(root);
  const db = new DatabaseSync(fx.dbPath);
  try {
    const input = {
      project: "maintenance-exchange",
      root,
      session_id: "maintenance-session",
      strategy: "TEST_FIRST",
      outcome: "SUCCESS",
      source_ref: "maintenance-outcome-1",
      evidence_ref: "test:evidence:1",
      evidence_refs: ["test:evidence:2"],
    } as never;
    const first = publishBrainOutcomeMemoryExchange(db, { project: "maintenance-exchange", root }, input, {
      status: "QUEUED", outcome_id: "brain_outcome_1", trace_id: "trace_1", strategy: "TEST_FIRST", outcome: "SUCCESS", evidence_ref: "test:evidence:1",
    });
    const second = publishBrainOutcomeMemoryExchange(db, { project: "maintenance-exchange", root }, input, {
      status: "UPDATED", outcome_id: "brain_outcome_1", trace_id: "trace_1", strategy: "TEST_FIRST", outcome: "SUCCESS", evidence_ref: "test:evidence:1",
    });
    const ignored = publishBrainOutcomeMemoryExchange(db, { project: "maintenance-exchange", root }, input, { status: "IGNORED" });
    assert.equal(first.status, "ENQUEUED");
    assert.equal(second.status, "ENQUEUED");
    assert.equal(first.event_id, second.event_id);
    assert.equal(ignored.status, "NOT_PUBLISHED");
    const row = db.prepare("SELECT origin_brain,status,evidence_refs_json FROM bae_memory_outbox WHERE event_id=?").get(first.event_id) as { origin_brain: string; status: string; evidence_refs_json: string };
    assert.equal(row.origin_brain, "experience");
    assert.equal(row.status, "PENDING");
    assert.deepEqual(JSON.parse(row.evidence_refs_json), ["test:evidence:2", "test:evidence:1"]);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS count FROM bae_memory_outbox").get() as { count: number }).count), 1);
  } finally {
    db.close();
  }
});

test("resolved causal investigations publish one evidence-bearing checkpoint", (t) => {
  const fx = fixture("causal-outcome-exchange");
  t.after(() => cleanup(fx));
  const root = join(fx.dir, "project");
  mkdirSync(root);
  const db = new DatabaseSync(fx.dbPath);
  try {
    const linkage = { status: "LINKED", trace_id: "trace-causal-1", actual_strategy: "CAUSAL_PROBE", evidence_refs: ["probe:evidence:1", "probe:evidence:2"] };
    const first = publishResolvedInvestigationMemoryExchange(db, { project: "causal-exchange", root, session: "maintenance-session" }, linkage);
    const replay = publishResolvedInvestigationMemoryExchange(db, { project: "causal-exchange", root, session: "maintenance-session" }, linkage);
    const blocked = publishResolvedInvestigationMemoryExchange(db, { project: "causal-exchange", root, session: "maintenance-session" }, { status: "NOT_LINKED", trace_id: "trace-causal-2" });
    assert.equal(first.status, "ENQUEUED");
    assert.equal(replay.status, "ENQUEUED");
    assert.equal(first.event_id, replay.event_id);
    assert.equal(blocked.status, "NOT_PUBLISHED");
    const row = db.prepare("SELECT event_type,origin_brain,status,evidence_refs_json FROM bae_memory_outbox WHERE event_id=?").get(first.event_id) as { event_type: string; origin_brain: string; status: string; evidence_refs_json: string };
    assert.deepEqual({ event_type: row.event_type, origin_brain: row.origin_brain, status: row.status }, { event_type: "checkpoint", origin_brain: "experience", status: "PENDING" });
    assert.deepEqual(JSON.parse(row.evidence_refs_json), linkage.evidence_refs);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS count FROM bae_memory_outbox").get() as { count: number }).count), 1);
  } finally {
    db.close();
  }
});

test("maintenance requires an explicit database and never falls back", () => {
  assert.throws(() => auditDatabase(""), (error: unknown) => code(error) === "MAINTENANCE_DB_REQUIRED");
  assert.throws(() => auditDatabase(join(process.cwd(), "data", "does-not-exist.db")), (error: unknown) => code(error) === "MAINTENANCE_DB_NOT_FOUND");
});

test("Experience Brain maintenance CLI reads recommendations from the primary policy store", (t) => {
  const fx = fixture("brain-cli");
  t.after(() => cleanup(fx));
  const root = join(fx.dir, "project");
  const experiencePath = join(fx.dir, "experience.sqlite");
  mkdirSync(root);
  const run = (action: string, extra: string[] = []): Record<string, unknown> => {
    const result = spawnSync(process.execPath, [MAINTENANCE_CLI, "brain", action, "--root", root, "--project", "brain-cli-test", "--db", fx.dbPath, "--experience-db", experiencePath, ...extra], {
      cwd: process.cwd(),
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };

  const status = run("status");
  assert.equal(status.operation, "policy");
  assert.equal(status.status, "OK");
  assert.equal(run("policy").status, "OK");
  assert.deepEqual(run("outcomes").outcomes, []);
  const primaryStore = openStore({ path: fx.dbPath });
  const experienceStore = openExperienceStore({ root, path: experiencePath });
  try {
    const recommendation = recommendExperienceStrategy({
      task: "Inspect the YAML configuration settings", project: "brain-cli-test", root, scope: "PROJECT",
      session_id: "brain-cli-session", turn_id: "brain-cli-turn", task_id: "brain-cli-task",
      investigation_id: "brain-cli-investigation", currentRevision: "cli-revision",
      db: primaryStore.db, policyDb: primaryStore.db,
    }, experienceStore);
    const observed = recordExperienceBrainObservation({
      task: "Inspect the YAML configuration settings", project: "brain-cli-test", root, scope: "PROJECT",
      recommendation_id: recommendation.recommendation_id, session_id: "brain-cli-session", turn_id: "brain-cli-turn",
      task_id: "brain-cli-task", investigation_id: "brain-cli-investigation",
      actions: [{ kind: "read_file", tool_use_id: "brain-cli-read" }], db: primaryStore.db, policyDb: primaryStore.db,
    });
    assert.equal(observed.status, "RECORDED");
    const unknownOutcome = recordExperienceBrainOutcome({
      task: "Inspect the YAML configuration settings", project: "brain-cli-test", root, scope: "PROJECT",
      recommendation_id: recommendation.recommendation_id, trace_id: String(observed.trace_id),
      session_id: "brain-cli-session", turn_id: "brain-cli-turn", strategy: recommendation.recommended_strategy,
      task_id: "brain-cli-task", investigation_id: "brain-cli-investigation",
      outcome: "INCONCLUSIVE", source_ref: "brain-cli-unknown-outcome", currentRevision: "cli-revision",
      db: primaryStore.db, policyDb: primaryStore.db,
    }, experienceStore);
    assert.equal(unknownOutcome.actual_strategy, null);
    assert.ok((unknownOutcome.diagnostics as string[]).includes("UNKNOWN_STRATEGY"));
  } finally {
    experienceStore.close();
    primaryStore.close();
  }
  const outcomes = run("outcomes");
  assert.ok(Array.isArray(outcomes.decision_traces) && outcomes.decision_traces.length === 1);
  assert.ok(Array.isArray(outcomes.attribution_diagnostics) && outcomes.attribution_diagnostics.length === 1);
  assert.ok((outcomes.attribution_diagnostics as Array<Record<string, unknown>>)[0]?.reasons instanceof Array);
  const recommendation = run("recommend", ["--task", "Inspect the YAML configuration settings"]);
  assert.equal(recommendation.operation, "recommend");
  assert.equal(recommendation.status, "OK");
  assert.equal(typeof recommendation.recommended_strategy, "string");
  const explained = run("explain", ["--task", "Inspect the YAML configuration settings"]);
  assert.equal(Array.isArray(explained.explanation), true);

  const rootKey = createHash("sha256").update(resolve(root).replace(/\\/gu, "/").toLowerCase()).digest("hex").slice(0, 32);
  const candidateId = "brain-cli-reset-candidate";
  const primary = new DatabaseSync(fx.dbPath);
  try {
    primary.prepare(`INSERT INTO experience_brain_outcomes(
      outcome_id,dedupe_key,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,accepted,applied,
      feature_json,delta_json,reason,occurred_at
    ) VALUES(?,?,?,?,?,?,?,?,?,1,0,'{}','{}','pending review',?)`).run(
      candidateId, "brain-cli-reset-candidate-dedupe", "PROJECT", "brain-cli-test", rootKey,
      "brain-cli-test", rootKey, "INVESTIGATE_FIRST", "PASS", "2026-11-07T00:00:00.000Z",
    );
  } finally { primary.close(); }
  const reset = run("reset-candidate", ["--id", candidateId, "--reason", "review rejected the candidate"]);
  assert.equal(reset.status, "RESET");
  assert.equal(reset.reset, true);

  const experience = new DatabaseSync(experiencePath);
  try {
    assert.equal(experience.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_policies'").get(), undefined);
  } finally { experience.close(); }
  const verifiedPrimary = new DatabaseSync(fx.dbPath);
  try {
    assert.notEqual(verifiedPrimary.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_policies'").get(), undefined);
    const stored = verifiedPrimary.prepare("SELECT accepted,applied,reason FROM experience_brain_outcomes WHERE outcome_id=?").get(candidateId) as { accepted: number; applied: number; reason: string };
    assert.deepEqual({ ...stored }, { accepted: 0, applied: 0, reason: "candidate reset: review rejected the candidate" });
  } finally { verifiedPrimary.close(); }
});

test("maintenance reads a checkpointed database without creating or changing sidecars", (t) => {
  const fx = fixture("readonly");
  t.after(() => cleanup(fx));
  insertRecord(fx.dbPath, { id: recordId(1), title: "Read-only anchor", body: "A temporary fixture proves the audit does not write." });
  const before = fileHashes(fx.dbPath);
  const report = auditDatabase(fx.dbPath, { now: "2026-10-18T00:00:00.000Z" });
  const after = fileHashes(fx.dbPath);
  assert.deepEqual(after, before);
  assert.equal(report.read_only, true);
  assert.equal(report.writes_performed, false);
  assert.equal(report.observability, "not_enabled");
});

test("maintenance snapshots a live WAL/SHM pair without changing source files", (t) => {
  const fx = fixture("wal-snapshot");
  const writer = new DatabaseSync(fx.dbPath);
  t.after(() => {
    writer.close();
    cleanup(fx);
  });

  writer.exec("PRAGMA journal_mode = WAL");
  const id = recordId(1);
  const kind = "fact";
  const project = "maintenance-test";
  const title = "Live WAL anchor";
  const body = "This committed row is read from a copied WAL pair.";
  const meta = {};
  const status = "UNPROVEN";
  const hash = contentHash({ kind, project, session_id: null, title, body, meta, status, stability: "normal" });
  writer.prepare(
    `INSERT INTO records
      (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, kind, project, null, title, body, JSON.stringify(meta), status, null, null, hash, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "normal", null);

  assert.equal(existsSync(`${fx.dbPath}-wal`), true, "fixture must have a live WAL sidecar");
  assert.equal(existsSync(`${fx.dbPath}-shm`), true, "fixture must have a live SHM sidecar");
  const before = fileHashes(fx.dbPath);
  const report = auditDatabase(fx.dbPath, { now: "2026-10-18T00:00:00.000Z" });
  const after = fileHashes(fx.dbPath);

  assert.deepEqual(after, before);
  assert.equal(report.scanned_records, 1);
  assert.equal(report.read_only, true);
  assert.equal(report.writes_performed, false);
});

test("serialized snapshot succeeds while an isolated WAL writer changes source metadata", async (t) => {
  const fx = fixture("wal-concurrent-writer");
  const writerCode = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS snapshot_writer_probe(value TEXT)");
    let n = 0;
    const timer = setInterval(() => {
      try { db.prepare("INSERT INTO snapshot_writer_probe(value) VALUES (?)").run("writer-" + n++); } catch {}
    }, 5);
    setTimeout(() => { clearInterval(timer); db.close(); process.exit(0); }, 1500);
  `;
  const writer = spawn(process.execPath, ["--input-type=module", "-e", writerCode, fx.dbPath], { stdio: "ignore", windowsHide: true });
  t.after(async () => {
    if (!writer.killed) writer.kill();
    if (writer.exitCode === null) await new Promise<void>((resolveExit) => writer.once("exit", () => resolveExit()));
    cleanup(fx);
  });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));

  let prepared: ReturnType<typeof prepareReadOnlySnapshotInput> | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4 && prepared === null; attempt += 1) {
    try { prepared = prepareReadOnlySnapshotInput(fx.dbPath); }
    catch (error) { lastError = error; }
  }
  assert.ok(prepared, `snapshot must tolerate concurrent writer metadata changes: ${String(lastError)}`);
  const snapshotDb = new DatabaseSync(readonlySqliteUrl(prepared), { readOnly: true });
  try {
    assert.equal((snapshotDb.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
    assert.equal((snapshotDb.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='records'").get() as { present?: number } | undefined)?.present, 1);
  } finally {
    snapshotDb.close();
    prepared.cleanup?.();
  }
});

test("maintenance reports real duplicate and conflict findings while preserving privacy", (t) => {
  const fx = fixture("findings");
  t.after(() => cleanup(fx));
  const secret = "MAINTENANCE-PRIVATE-CANARY-7F1B";
  insertRecord(fx.dbPath, { id: recordId(1), title: "Cache policy", body: `The cache is enabled for diagnostics ${secret}.` });
  insertRecord(fx.dbPath, { id: recordId(2), title: "Cache policy", body: `The cache is enabled for diagnostics ${secret}.` });
  insertRecord(fx.dbPath, { id: recordId(3), title: "Billing deployment flag", body: "The billing deployment flag is enabled for the release pipeline." });
  insertRecord(fx.dbPath, { id: recordId(4), title: "Billing deployment flag", body: "The billing deployment flag is disabled for the release pipeline." });
  const report = auditDatabase(fx.dbPath, { now: "2026-10-18T00:00:00.000Z" });
  assert.ok(report.findings.some((finding) => finding.category === "exact_duplicate" && finding.record_ids.length === 2));
  assert.ok(report.findings.some((finding) => finding.category === "conflict" && finding.record_ids.includes(recordId(3)) && finding.record_ids.includes(recordId(4))));
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes("Cache policy"), false);
  assert.equal(serialized.includes("maintenance-test"), false);
  assert.ok(report.findings.every((finding) => finding.requires_human_review === true && finding.evidence.length > 0 && finding.limitations.length > 0));
  assert.ok(maintenanceRecommendations(report).every((recommendation) => recommendation.finding_id.startsWith("mm1_")));
  assert.match(formatMaintenanceMarkdown(report), /Read-only: \*\*true\*\*/);
});

test("nullable provenance is accepted and explicit lifecycle metadata is checked", (t) => {
  const fx = fixture("metadata");
  t.after(() => cleanup(fx));
  insertRecord(fx.dbPath, { id: recordId(1), title: "Nullable source", body: "A nullable source reference is valid." });
  insertRecord(fx.dbPath, { id: recordId(2), title: "Expired source", body: "An explicit validity window is expired." });
  insertMeta(fx.dbPath, recordId(1));
  const db = new DatabaseSync(fx.dbPath);
  db.prepare("INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength) VALUES(?,?,?,?,?)").run(recordId(1), "user", null, "2026-01-01T00:00:00.000Z", 0.75);
  db.prepare("INSERT INTO record_meta(record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id) VALUES(?,?,?,?,?,?,?,?,?,?)").run(recordId(2), null, null, "2020-01-01T00:00:00.000Z", 0.5, 0.5, "ACTIVE", "L1", recordId(2), recordId(2));
  db.close();
  const report = auditDatabase(fx.dbPath, { now: "2026-10-18T00:00:00.000Z" });
  assert.equal(report.findings.some((finding) => finding.category === "provenance" && finding.record_ids.includes(recordId(1))), false);
  assert.ok(report.findings.some((finding) => finding.category === "stale" && finding.record_ids.includes(recordId(2))));
});

test("different provenance keeps identical text as a review candidate, without leaking refs", (t) => {
  const fx = fixture("provenance-difference");
  t.after(() => cleanup(fx));
  insertRecord(fx.dbPath, { id: recordId(1), title: "Source-sensitive rule", body: "The source-sensitive rule has one stable statement." });
  insertRecord(fx.dbPath, { id: recordId(2), title: "Source-sensitive rule", body: "The source-sensitive rule has one stable statement." });
  const secretRefA = "PRIVATE-PROVENANCE-REF-A";
  const secretRefB = "PRIVATE-PROVENANCE-REF-B";
  insertProvenance(fx.dbPath, recordId(1), secretRefA);
  insertProvenance(fx.dbPath, recordId(2), secretRefB);
  const report = auditDatabase(fx.dbPath);
  assert.equal(report.findings.some((finding) => finding.category === "exact_duplicate" && finding.record_ids.includes(recordId(1)) && finding.record_ids.includes(recordId(2))), false);
  assert.ok(report.findings.some((finding) => finding.category === "possible_duplicate" && finding.record_ids.includes(recordId(1)) && finding.record_ids.includes(recordId(2))));
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(secretRefA), false);
  assert.equal(serialized.includes(secretRefB), false);
});

test("unmigrated input fails read-only with a typed schema error and is not repaired", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-maintenance-unmigrated-"));
  const dbPath = join(dir, "unmigrated.db");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE marker(value TEXT)");
  db.close();
  const before = fileHashes(dbPath);
  assert.throws(() => auditDatabase(dbPath), (error: unknown) => code(error) === "SCHEMA_MIGRATION_REQUIRED");
  assert.deepEqual(fileHashes(dbPath), before);
});

test("a malformed WAL is rejected instead of silently ignored", (t) => {
  const fx = fixture("wal-gap");
  t.after(() => cleanup(fx));
  insertRecord(fx.dbPath, { id: recordId(1), title: "WAL anchor", body: "The sidecar fixture is only for the read-only guard." });
  const walPath = `${fx.dbPath}-wal`;
  const db = new DatabaseSync(fx.dbPath);
  db.close();
  writeFileSync(walPath, Buffer.from("not-a-wal"));
  const before = fileHashes(fx.dbPath);
  assert.throws(() => auditDatabase(fx.dbPath), (error: unknown) => code(error) === "READ_SNAPSHOT_UNSAFE");
  assert.deepEqual(fileHashes(fx.dbPath), before);
});

test("maintenance CLI rejects output paths for the database and every SQLite sidecar", (t) => {
  const fx = fixture("output-collision");
  t.after(() => cleanup(fx));
  const before = fileHashes(fx.dbPath);
  const outputs = [fx.dbPath, `${fx.dbPath}-wal`, `${fx.dbPath}-shm`, `${fx.dbPath}-journal`];

  for (const output of outputs) {
    const result = spawnSync(process.execPath, [MAINTENANCE_CLI, "--db", fx.dbPath, "--json-out", output], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(result.status, 0, `output collision must fail: ${output}`);
    assert.match(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, /output path must not replace/i);
    assert.deepEqual(fileHashes(fx.dbPath), before, `protected source files must remain unchanged: ${output}`);
  }
});

test("maintenance CLI rejects hard-link and symlink aliases of the audited database", (t) => {
  const fx = fixture("output-aliases");
  t.after(() => cleanup(fx));
  const hardLink = join(fx.dir, "db-hard-link.json");
  linkSync(fx.dbPath, hardLink);
  const hardResult = spawnSync(process.execPath, [MAINTENANCE_CLI, "--db", fx.dbPath, "--json-out", hardLink], { encoding: "utf8", windowsHide: true });
  assert.notEqual(hardResult.status, 0);
  assert.match(`${hardResult.stdout ?? ""}\n${hardResult.stderr ?? ""}`, /output path must not replace/i);

  const symlink = join(fx.dir, "db-symlink.json");
  try {
    symlinkSync(fx.dbPath, symlink, "file");
  } catch (error) {
    t.skip(`file symlink unavailable on this host: ${String(error)}`);
    return;
  }
  const symlinkResult = spawnSync(process.execPath, [MAINTENANCE_CLI, "--db", fx.dbPath, "--json-out", symlink], { encoding: "utf8", windowsHide: true });
  assert.notEqual(symlinkResult.status, 0);
  assert.match(`${symlinkResult.stdout ?? ""}\n${symlinkResult.stderr ?? ""}`, /output path must not replace/i);
});
