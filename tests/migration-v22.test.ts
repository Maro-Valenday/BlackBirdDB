import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { migrate, SCHEMA_VERSION } from "../src/core/store.ts";
import { MIGRATION_V22 } from "../src/core/migrate-v22.ts";
import { openMigratedStoreAtVersion } from "./support/migrated-store.ts";

test("V22 provisions durable acquisition exchange tables without changing existing rows", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-v22-"));
  const store = openMigratedStoreAtVersion(21, { path: join(root, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  const beforeRecords = Number((store.db.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n);
  assert.equal(SCHEMA_VERSION, 23);
  store.db.exec("BEGIN IMMEDIATE");
  try {
    MIGRATION_V22.up(store.db);
    store.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?,?)").run(22, new Date().toISOString());
    store.db.exec("COMMIT");
  } catch (error) {
    try { store.db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw error;
  }
  assert.equal(store.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, 22);
  assert.equal(Number((store.db.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n), beforeRecords);

  const tables = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
  assert.equal(tables.has("bae_memory_outbox"), true);
  assert.equal(tables.has("memory_acquisition_ledger"), true);
  const outboxColumns = (store.db.prepare("PRAGMA table_info(bae_memory_outbox)").all() as Array<{ name: string }>).map((row) => row.name);
  const ledgerColumns = (store.db.prepare("PRAGMA table_info(memory_acquisition_ledger)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(outboxColumns, ["event_id", "project", "root", "session", "event_type", "text", "outcome", "source_ref", "correlation_id", "causation_id", "idempotency_key", "evidence_refs_json", "origin_brain", "status", "attempts", "available_at", "lease_until", "last_error", "payload_hash", "source_version"]);
  assert.deepEqual(ledgerColumns, ["event_id", "idempotency_key", "api_version", "event_type", "source", "source_version", "project", "root", "session", "timestamp", "payload_type", "payload_json", "evidence_json", "correlation_id", "causation_id", "origin_brain", "consumer", "payload_hash", "status", "reason", "candidate_id", "memory_id", "attempts", "created_at", "updated_at"]);
  const indexes = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((row) => row.name));
  for (const name of ["bae_memory_outbox_ready", "memory_acquisition_ledger_scope", "memory_acquisition_ledger_idempotency", "memory_acquisition_ledger_status"]) assert.equal(indexes.has(name), true, name);
  assert.equal(store.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(migrate(store.db).applied, [23]);
  assert.equal(store.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, 23);
  assert.deepEqual(migrate(store.db).applied, []);
});
