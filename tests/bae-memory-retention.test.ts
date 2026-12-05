import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BaeMemoryOutbox, pruneBaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";

function event(index: number, evidenceRefs: string[] = []) {
  return {
    project: "retention-project",
    root: "C:/retention",
    session: "retention-session",
    eventType: "execution_result" as const,
    text: `retention event ${index}`,
    outcome: "success" as const,
    sourceRef: `retention:${index}`,
    idempotencyKey: `retention:${index}`,
    evidenceRefs,
  };
}

test("outbox retention removes only old delivered rows without evidence", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    for (let index = 0; index < 4; index += 1) outbox.enqueue(event(index));
    outbox.enqueue(event(4, ["evidence:keep"]));
    db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED', available_at=? WHERE source_ref IN (?,?,?,?)")
      .run("2020-01-01T00:00:00.000Z", "retention:0", "retention:1", "retention:2", "retention:3");
    db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED', available_at=? WHERE source_ref=?")
      .run("2020-01-01T00:00:00.000Z", "retention:4");
    const result = pruneBaeMemoryOutbox(db, { retentionDays: 1, now: new Date("2021-01-01T00:00:00.000Z") });
    assert.equal(result.deletedByAge, 4);
    assert.equal(result.deletedQuarantined, 0);
    assert.equal(result.remaining, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox WHERE source_ref=?").get("retention:4") as { n: number }).n, 1);
  } finally { db.close(); }
});

test("outbox count retention preserves active, quarantined, and evidence rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    for (let index = 0; index < 5; index += 1) outbox.enqueue(event(index));
    outbox.enqueue(event(5, ["evidence:keep"]));
    db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED', available_at=? WHERE source_ref IN (?,?,?)")
      .run("2020-01-01T00:00:00.000Z", "retention:0", "retention:1", "retention:2");
    db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING' WHERE source_ref=?").run("retention:3");
    db.prepare("UPDATE bae_memory_outbox SET status='QUARANTINED', available_at=? WHERE source_ref=?")
      .run("2020-01-01T00:00:00.000Z", "retention:4");
    db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED', available_at=? WHERE source_ref=?")
      .run("2020-01-01T00:00:00.000Z", "retention:5");
    const result = pruneBaeMemoryOutbox(db, { maxRows: 3, now: new Date("2020-01-02T00:00:00.000Z") });
    assert.equal(result.deletedByAge, 0);
    assert.equal(result.deletedByCount, 3);
    assert.equal(result.deletedQuarantined, 0);
    assert.equal(result.remaining, 3);
    assert.equal((db.prepare("SELECT status FROM bae_memory_outbox WHERE source_ref=?").get("retention:3") as { status: string }).status, "PROCESSING");
    assert.equal((db.prepare("SELECT status FROM bae_memory_outbox WHERE source_ref=?").get("retention:4") as { status: string }).status, "QUARANTINED");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox WHERE source_ref=?").get("retention:5") as { n: number }).n, 1);
    const rerun = pruneBaeMemoryOutbox(db, { maxRows: 3, now: new Date("2020-01-02T00:00:00.000Z") });
    assert.deepEqual(rerun, { deletedByAge: 0, deletedByCount: 0, deletedQuarantined: 0, remaining: 3 });
  } finally { db.close(); }
});

test("quarantine retention requires an explicit window and still preserves evidence", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    outbox.enqueue(event(1));
    outbox.enqueue(event(2, ["evidence:keep"]));
    db.prepare("UPDATE bae_memory_outbox SET status='QUARANTINED', available_at=?").run("2020-01-01T00:00:00.000Z");
    const result = pruneBaeMemoryOutbox(db, { retentionDays: 1, quarantineRetentionDays: 1, now: new Date("2021-01-01T00:00:00.000Z") });
    assert.equal(result.deletedQuarantined, 1);
    assert.equal(result.remaining, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox WHERE source_ref=?").get("retention:2") as { n: number }).n, 1);
  } finally { db.close(); }
});

test("missing outbox schema is a no-op", () => {
  const db = new DatabaseSync(":memory:");
  try { assert.deepEqual(pruneBaeMemoryOutbox(db), { deletedByAge: 0, deletedByCount: 0, deletedQuarantined: 0, remaining: 0 }); }
  finally { db.close(); }
});

test("outbox retention preserves rows referenced by the acquisition ledger", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    const linked = outbox.enqueue({
      project: "ledger-retention", root: "C:/ledger-retention", session: "session",
      eventType: "execution_result", text: "linked outcome", outcome: "success", sourceRef: "linked", idempotencyKey: "linked",
    });
    const unlinked = outbox.enqueue({
      project: "ledger-retention", root: "C:/ledger-retention", session: "session",
      eventType: "execution_result", text: "unlinked outcome", outcome: "success", sourceRef: "unlinked", idempotencyKey: "unlinked",
    });
    db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED', available_at=?").run("2020-01-01T00:00:00.000Z");
    db.prepare(`INSERT INTO memory_acquisition_ledger(
      event_id,idempotency_key,api_version,event_type,source,source_version,project,root,session,timestamp,
      payload_type,payload_json,evidence_json,correlation_id,causation_id,origin_brain,consumer,payload_hash,status,
      reason,candidate_id,memory_id,attempts,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      linked.eventId, "ledger-linked", "memory-brain.v1", "observation", "test", "test.v1", linked.project, linked.root, linked.session,
      "2020-01-01T00:00:00.000Z", "text", "{}", null, "corr", null, "host", "memory-brain", "hash", "ACQUIRED",
      "linked", "candidate-1", null, 1, "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z",
    );
    const result = pruneBaeMemoryOutbox(db, { retentionDays: 1, now: new Date("2021-01-01T00:00:00.000Z") });
    assert.equal(result.deletedByAge, 1);
    assert.equal(result.remaining, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox WHERE event_id=?").get(linked.eventId) as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox WHERE event_id=?").get(unlinked.eventId) as { n: number }).n, 0);
  } finally { db.close(); }
});
