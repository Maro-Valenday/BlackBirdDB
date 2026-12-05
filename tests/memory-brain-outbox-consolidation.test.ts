import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { listCandidates } from "../src/core/candidates.ts";
import { createMemoryBrain } from "../src/memory-brain/index.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("experience outbox delivery runs bounded consolidation and makes project memory retrievable", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-memory-outbox-consolidation-"));
  const store = openMigratedStore({ path: join(directory, "blackbird.db") });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

  const identity = { project: "outbox-consolidation-project", root: join(directory, "root"), session: "session-a" } as const;
  const brain = createMemoryBrain({ db: store.db, identity });
  const bridge = new BaeMemoryBridge({
    outbox: new BaeMemoryOutbox(store.db),
    identity,
    core: brain,
  });
  const queued = bridge.publishExperienceOutcome({
    outcomeId: "outbox-consolidation-001",
    outcome: "success",
    sourceRef: "experience:outbox-consolidation-001",
    evidenceRefs: ["test_run:outbox-consolidation-001"],
    text: "Decision: the durable outbox bridge is the project memory path.",
  });

  const delivery = bridge.drain({ limit: 8 });
  assert.deepEqual(delivery, { delivered: 1, retried: 0, quarantined: 0 });
  const candidate = listCandidates(store.db, identity.project).find((row) => row.claim.includes("durable outbox bridge"));
  assert.ok(candidate?.promoted_record_id);
  assert.equal(candidate?.status, "UNPROVEN");
  const ledger = store.db.prepare("SELECT event_id,status,candidate_id,memory_id FROM memory_acquisition_ledger WHERE event_id=?").get(queued.eventId) as Record<string, unknown>;
  assert.equal(ledger.status, "ACQUIRED");
  assert.equal(ledger.candidate_id, candidate?.id);
  assert.equal(ledger.memory_id, candidate?.promoted_record_id);

  const record = store.db.prepare("SELECT session_id,status,meta FROM records WHERE id=?").get(candidate?.promoted_record_id) as { session_id: string | null; status: string; meta: string };
  assert.equal(record.session_id, null);
  assert.equal(record.status, "UNPROVEN");
  assert.equal(JSON.parse(record.meta).memory_brain.evidence_reference, "test_run:outbox-consolidation-001");

  const secondSession = createMemoryBrain({ db: store.db, identity: { ...identity, session: "session-b" } });
  assert.ok(secondSession.retrieve({ query: "durable outbox bridge project memory" }).records.some((row) => row.id === candidate?.promoted_record_id));
});
