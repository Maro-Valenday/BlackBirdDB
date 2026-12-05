import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MemoryAcquisitionLedger, pruneMemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";

function raw(eventId: string, payload: Record<string, unknown> = { text: "retention probe" }, extra: Record<string, unknown> = {}) {
  return { api_version: "memory-brain.v1", event_id: eventId, event_type: "observation", source: "test", source_version: "test.v1", timestamp: new Date().toISOString(), payload_type: "text", payload, ...extra };
}

test("acquisition retention removes only old unreferenced terminal rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const ledger = new MemoryAcquisitionLedger(db);
    const context = { identity: { project: "retention-project", root: "C:/retention", session: "retention-session" }, adapter: "test", source: "test" as const, source_version: "test.v1" };
    ledger.ingest(raw("old-drop"), context, () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "KEEP", reason: "no candidate" }));
    ledger.ingest(raw("old-evidence", { text: "retained evidence" }, { evidence_metadata: { references: ["test:evidence"], source: "test" } }), context, () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "KEEP", reason: "evidence" }));
    ledger.ingest(raw("old-filtered"), context, () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "noise" }));
    ledger.ingest(raw("old-failed"), context, () => { throw new Error("temporary failure"); });
    ledger.ingest({ api_version: "memory-brain.invalid", event_id: "old-quarantine", event_type: "observation", source: "test", source_version: "test.v1", payload_type: "text", payload: {} }, context, () => { throw new Error("must not acquire"); });
    db.prepare("UPDATE memory_acquisition_ledger SET updated_at=?").run("2020-01-01T00:00:00.000Z");
    const result = pruneMemoryAcquisitionLedger(db, { retentionDays: 1, now: new Date("2021-01-01T00:00:00.000Z") });
    assert.equal(result.deletedByAge, 2);
    const rows = db.prepare("SELECT event_id,status FROM memory_acquisition_ledger ORDER BY event_id").all() as Array<{ event_id: string; status: string }>;
    assert.deepEqual(rows.map((row) => row.status).sort(), ["ACQUIRED", "FAILED", "QUARANTINED"]);
  } finally { db.close(); }
});
