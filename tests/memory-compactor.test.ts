import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  compareMemoryArchive, createMemoryArchive, listMemoryArchives, restoreMemoryArchive, verifyMemoryArchive,
} from "../src/core/memory-archive.ts";
import {
  applySemanticCompactionPlan, buildSemanticCompactionPlan, listSemanticCompactionVersions,
  readSemanticCompactionVersion, revertSemanticCompaction,
} from "../src/core/semantic-compaction.ts";
import { contentHash } from "../src/core/text.ts";
import { BlackBirdError, migrate, openStore } from "../src/core/store.ts";

const MAINTENANCE_CLI = fileURLToPath(new URL("../scripts/memory-maintenance.ts", import.meta.url));

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-compactor-${label}-`));
  const dbPath = join(directory, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(store.db); } finally { store.close(); }
  return { directory, dbPath };
}

function insertRecord(db: DatabaseSync, input: { id: string; project?: string; title: string; body: string; status?: string; sourceRef?: string }): void {
  const project = input.project ?? "compactor-project";
  const kind = "fact";
  const status = input.status ?? "UNPROVEN";
  const meta = {};
  const hash = contentHash({ kind, project, session_id: null, title: input.title, body: input.body, meta, status, stability: "normal" });
  db.prepare(`INSERT INTO records
    (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.id, kind, project, null, input.title, input.body, "{}", status, null, null, hash, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "normal", "test");
  if (input.sourceRef !== undefined) {
    db.prepare("INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength) VALUES(?,?,?,?,?)")
      .run(input.id, "test", input.sourceRef, "2026-01-02T00:00:00.000Z", 0.9);
  }
}

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sqliteFileHashes(path: string): Array<string | null> {
  return [path, `${path}-wal`, `${path}-shm`].map((item) => existsSync(item) ? hash(item) : null);
}

test("archive create produces an independently readable ZIP with a checked manifest and safe restore", (t) => {
  const fx = fixture("archive");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const writer = new DatabaseSync(fx.dbPath);
  const archiveDir = join(fx.directory, "archives");
  const archivePath = join(archiveDir, "memory.zip");
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    insertRecord(writer, { id: "rec_0000000000000001", title: "Archive source", body: "A committed record is retained in the archived SQLite database." });
    assert.equal(existsSync(`${fx.dbPath}-wal`), true, "fixture must exercise a live WAL");
    const sourceFilesBefore = sqliteFileHashes(fx.dbPath);
    const created = createMemoryArchive(fx.dbPath, archivePath, new Date("2026-10-26T00:00:00.000Z"));
    assert.deepEqual(sqliteFileHashes(fx.dbPath), sourceFilesBefore, "archive creation must not change the database or WAL sidecars");
    assert.equal(created.status, "CREATED");
  } finally { writer.close(); }
  const bytes = readFileSync(archivePath);
  assert.equal(bytes.subarray(0, 4).toString("hex"), "504b0304", "the output must be a ZIP local-file header");
  assert.equal(verifyMemoryArchive(archivePath).status, "VALID");
  const archiveHash = hash(archivePath);
  assert.throws(() => createMemoryArchive(fx.dbPath, archivePath), /ARCHIVE_TARGET_EXISTS/u);
  assert.equal(hash(archivePath), archiveHash, "a repeated create must not overwrite an existing archive");
  assert.equal(listMemoryArchives(archiveDir)[0]?.status, "UNVERIFIED");
  assert.equal((compareMemoryArchive(fx.dbPath, archivePath) as { identical: boolean }).identical, true);

  const metadataDb = new DatabaseSync(fx.dbPath);
  try {
    metadataDb.prepare(`INSERT INTO record_meta
      (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
      "rec_0000000000000001", "2026-10-26T00:00:00.000Z", null, null, 0.9, 0.9, "ACTIVE", "L1", "canon-archive", "cluster-archive",
    );
  } finally { metadataDb.close(); }
  const metadataDiff = compareMemoryArchive(fx.dbPath, archivePath) as { identical: boolean; changed: string[] };
  assert.equal(metadataDiff.identical, false);
  assert.deepEqual(metadataDiff.changed, ["rec_0000000000000001"], "lifecycle metadata must be part of archive comparison");

  if (process.platform === "win32") {
    const extract = join(fx.directory, "independent-extract");
    const expanded = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive -LiteralPath $env:BBDB_TEST_ARCHIVE -DestinationPath $env:BBDB_TEST_EXTRACT"], {
      encoding: "utf8", windowsHide: true, timeout: 15_000,
      env: { ...process.env, BBDB_TEST_ARCHIVE: archivePath, BBDB_TEST_EXTRACT: extract },
    });
    assert.equal(expanded.status, 0, `${expanded.stdout}\n${expanded.stderr}`);
    const manifest = JSON.parse(readFileSync(join(extract, "manifest.json"), "utf8")) as { files: Array<{ path: string; sha256: string; bytes: number }> };
    const archivedDb = readFileSync(join(extract, "blackbird.db"));
    assert.equal(manifest.files[0]?.path, "blackbird.db");
    assert.equal(manifest.files[0]?.bytes, archivedDb.length);
    assert.equal(manifest.files[0]?.sha256, createHash("sha256").update(archivedDb).digest("hex"));
    const check = new DatabaseSync(join(extract, "blackbird.db"), { readOnly: true });
    try { assert.equal((check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok"); }
    finally { check.close(); }
  }

  const restoredDir = join(fx.directory, "restored");
  assert.equal(restoreMemoryArchive(archivePath, restoredDir).status, "RESTORED");
  assert.equal(existsSync(join(restoredDir, "blackbird.db")), true);
  assert.throws(() => restoreMemoryArchive(archivePath, restoredDir), /ARCHIVE_RESTORE_TARGET_EXISTS/u);
  writeFileSync(join(fx.directory, "occupied.txt"), "preserve this file");
  const occupied = join(fx.directory, "occupied-destination");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "marker.txt"), "preserve this file");
  assert.throws(() => restoreMemoryArchive(archivePath, occupied), /ARCHIVE_RESTORE_TARGET_EXISTS/u);
  assert.equal(readFileSync(join(occupied, "marker.txt"), "utf8"), "preserve this file");

  const damagedPath = join(archiveDir, "damaged.zip");
  const damaged = Buffer.from(bytes);
  damaged[0] = 0;
  writeFileSync(damagedPath, damaged);
  assert.equal(verifyMemoryArchive(damagedPath).status, "INVALID");

  const mismatchPath = join(archiveDir, "header-mismatch.zip");
  const mismatch = Buffer.from(bytes);
  const localNameOffset = mismatch.indexOf(Buffer.from("blackbird.db"));
  assert.ok(localNameOffset >= 0);
  mismatch[localNameOffset + 1] ^= 1;
  writeFileSync(mismatchPath, mismatch);
  assert.equal((verifyMemoryArchive(mismatchPath) as { error: string }).error, "ARCHIVE_LOCAL_HEADER_INVALID");

  const traversalPath = join(archiveDir, "traversal.zip");
  const traversal = Buffer.from(bytes);
  const originalName = Buffer.from("blackbird.db");
  const traversalName = Buffer.from("../evil.txtx");
  assert.equal(traversalName.length, originalName.length);
  let offset = 0;
  while ((offset = traversal.indexOf(originalName, offset)) >= 0) {
    traversal.set(traversalName, offset);
    offset += originalName.length;
  }
  writeFileSync(traversalPath, traversal);
  assert.equal((verifyMemoryArchive(traversalPath) as { error: string }).error, "ARCHIVE_ENTRY_PATH_INVALID");
});

test("semantic plan preserves exact source identities, conflicts, statuses and provenance without editing originals", (t) => {
  const fx = fixture("semantic");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const db = new DatabaseSync(fx.dbPath);
  try {
    insertRecord(db, { id: "rec_0000000000000011", title: "Resolver fallback", body: "The resolver retries the dependency graph once.", status: "PROVEN", sourceRef: "test://verified-resolver" });
    insertRecord(db, { id: "rec_0000000000000012", title: " Resolver fallback ", body: "The resolver retries the dependency graph once.\r\n", status: "SUPERSEDED", sourceRef: "test://superseded-resolver" });
    insertRecord(db, { id: "rec_0000000000000013", title: "Resolver fallback", body: "A similar title with a different cause must remain separate." });
    insertRecord(db, { id: "rec_0000000000000014", project: "another-project", title: "Resolver fallback", body: "The resolver retries the dependency graph once." });
    insertRecord(db, { id: "rec_0000000000000015", title: "Graph is acyclic", body: "The graph contains no cycle.", status: "SUPERSEDED", sourceRef: "test://old-graph" });
    insertRecord(db, { id: "rec_0000000000000016", title: "Graph contains a cycle", body: "The graph does contain a cycle.", status: "UNPROVEN", sourceRef: "test://current?token=semantic-secret-value" });
    db.prepare("INSERT INTO record_links(from_id,to_id,relation,reason,created_at) VALUES(?,?,?,?,?)")
      .run("rec_0000000000000015", "rec_0000000000000016", "CONTRADICTS", "opposing measured outcomes", "2026-01-03T00:00:00.000Z");
  } finally { db.close(); }

  const before = hash(fx.dbPath);
  const first = buildSemanticCompactionPlan(fx.dbPath, new Date("2026-10-26T00:00:00.000Z"));
  const second = buildSemanticCompactionPlan(fx.dbPath, new Date("2026-10-26T00:00:00.000Z"));
  assert.equal(first.plan_hash, second.plan_hash);
  assert.deepEqual(first.derived, second.derived);
  const duplicate = first.derived.find((item) => item.kind === "exact_duplicate_group");
  assert.deepEqual(duplicate?.source_ids, ["rec_0000000000000011", "rec_0000000000000012"]);
  assert.equal(duplicate?.level, "L2");
  assert.equal(duplicate?.project, "compactor-project");
  assert.equal(duplicate?.metadata.validity, "CURRENT_AT_PLAN");
  assert.equal(duplicate?.metadata.method, "deterministic");
  assert.equal(duplicate?.metadata.source_fingerprint, duplicate?.source_checksum);
  assert.ok((duplicate?.metadata.estimated_input_tokens ?? 0) > 0);
  assert.ok((duplicate?.metadata.estimated_output_tokens ?? 0) > 0);
  assert.equal(duplicate?.metadata.generated_at, "2026-10-26T00:00:00.000Z");
  assert.deepEqual(duplicate?.source_statuses.map((item) => item.status), ["PROVEN", "SUPERSEDED"]);
  assert.ok(duplicate?.provenance.some((item) => item.records.some((record) => record.source_ref === "test://verified-resolver")));
  const conflict = first.derived.find((item) => item.relation === "CONTRADICTS");
  assert.equal(conflict?.conflict, true);
  assert.deepEqual(conflict?.source_ids, ["rec_0000000000000015", "rec_0000000000000016"]);
  assert.match(conflict?.compact_content ?? "", /opposing claims|contradiction/i);
  assert.equal(JSON.stringify(first).includes("semantic-secret-value"), false, "derived provenance must redact credential-like source references");
  assert.equal(first.derived.some((item) => item.source_ids.includes("rec_0000000000000014")), false, "scope boundaries must not cross");
  assert.equal(hash(fx.dbPath), before, "preview reads must leave the database bytes unchanged");

  const stateDir = join(fx.directory, "semantic-state");
  const applied = applySemanticCompactionPlan(fx.dbPath, first, stateDir);
  assert.equal(applied.status, "APPLIED");
  const saved = readSemanticCompactionVersion(stateDir, first.plan_id);
  assert.deepEqual(saved.derived, first.derived);
  assert.equal((listSemanticCompactionVersions(stateDir) as { versions: Array<{ status: string }> }).versions[0]?.status, "VALID");
  assert.equal((revertSemanticCompaction(stateDir, first.plan_id) as { status: string }).status, "REVERTED");
  assert.equal(hash(fx.dbPath), before, "apply and revert only write versioned derived files");
  const original = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    assert.equal((original.prepare("SELECT body FROM records WHERE id=?").get("rec_0000000000000011") as { body: string }).body, "The resolver retries the dependency graph once.");
  } finally { original.close(); }
});

test("semantic apply refuses a stale preview after source memory changes", (t) => {
  const fx = fixture("semantic-stale");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const db = new DatabaseSync(fx.dbPath);
  try { insertRecord(db, { id: "rec_0000000000000021", title: "Stable source", body: "The original row is retained." }); }
  finally { db.close(); }
  const preview = buildSemanticCompactionPlan(fx.dbPath);
  const changed = new DatabaseSync(fx.dbPath);
  try { insertRecord(changed, { id: "rec_0000000000000022", title: "New source", body: "A later source invalidates the old plan." }); }
  finally { changed.close(); }
  assert.throws(
    () => applySemanticCompactionPlan(fx.dbPath, preview, join(fx.directory, "semantic-state")),
    (error: unknown) => error instanceof BlackBirdError && error.code === "SEMANTIC_SOURCE_CHANGED",
  );
});

test("maintenance CLI exposes archive, semantic and task workflows over isolated paths", (t) => {
  const fx = fixture("cli-workflows");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const db = new DatabaseSync(fx.dbPath);
  try {
    insertRecord(db, { id: "rec_0000000000000031", title: "CLI source", body: "The CLI workflow retains this source row." });
    insertRecord(db, { id: "rec_0000000000000032", title: "CLI source", body: "The CLI workflow retains this source row." });
  } finally { db.close(); }

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [MAINTENANCE_CLI, ...args], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const archive = join(fx.directory, "cli.zip");
  assert.equal(run("archive", "create", "--db", fx.dbPath, "--out", archive)["status"], "CREATED");
  assert.equal(run("archive", "verify", "--archive", archive)["status"], "VALID");
  assert.equal(run("archive", "restore", "--archive", archive, "--to", join(fx.directory, "cli-restore"))["status"], "RESTORED");

  const stateDir = join(fx.directory, "semantic-state");
  const planPath = join(fx.directory, "semantic-plan.json");
  const plan = run("semantic", "plan", "--db", fx.dbPath, "--out", planPath);
  const version = String(plan["plan_id"]);
  const sidecarPlan = spawnSync(process.execPath, [MAINTENANCE_CLI, "semantic", "plan", "--db", fx.dbPath, "--out", `${fx.dbPath}-wal`], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  assert.notEqual(sidecarPlan.status, 0);
  assert.match(sidecarPlan.stderr, /sidecars/u);
  assert.equal(run("semantic", "apply", "--db", fx.dbPath, "--plan", planPath, "--dir", stateDir)["status"], "APPLIED");
  assert.equal(run("semantic", "show", "--version", version, "--dir", stateDir)["plan_id"], version);
  assert.equal(run("semantic", "list", "--dir", stateDir)["active"], version);
  assert.equal(run("semantic", "revert", "--version", version, "--dir", stateDir)["status"], "REVERTED");

  const root = join(fx.directory, "task-project");
  mkdirSync(root, { recursive: true });
  const inputPath = join(fx.directory, "task-input.json");
  writeFileSync(inputPath, JSON.stringify({
    objective: "Keep the task goal explicit", acceptance_criteria: ["Checkpoint can be reloaded"], constraints: ["Keep original checkpoint"],
    confirmed_facts: [{ text: "The task fixture exists", sources: ["test:memory-compactor.test.ts"] }],
    hypotheses: [], rejected_hypotheses: [], completed_actions: [], checks: [], blockers: [], next_action: "Reload the checkpoint", changed_files: [],
  }), "utf8");
  const taskArgs = ["--root", root, "--project", "cli-project", "--session", "cli-session"];
  const taskDir = join(fx.directory, "task-state");
  const task = run("task", "save", ...taskArgs, "--input", inputPath, "--state-dir", taskDir);
  const restored = run("task", "restore", ...taskArgs, "--id", String(task["id"]), "--state-dir", taskDir);
  assert.equal(restored["restored_from"], task["id"]);
  assert.equal((run("task", "show", ...taskArgs, "--state-dir", taskDir)["state"] as Record<string, unknown>)["id"], restored["id"]);
});
