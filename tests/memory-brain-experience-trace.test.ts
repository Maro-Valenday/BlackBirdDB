import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { MemoryBrainCore } from "../src/memory-brain/core.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("experience trace records evidence presence and only an opaque reference hash", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-memory-experience-trace-regression-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  const identity = { project: "experience-trace-project", root, session: "experience-trace-session" } as const;
  const brain = new MemoryBrainCore({ db: store.db, identity }).start();
  const evidenceReference = "evidence:trace-regression-1";
  const secret = "PRIVATE_EVIDENCE_PAYLOAD_MUST_NOT_BE_LOGGED";
  const result = brain.acceptExperience({
    apiVersion: "memory-brain.v1",
    identity,
    text: "The bounded retrieval strategy succeeded with verified evidence.",
    outcome: "success",
    source: "experience",
    evidenceRefs: [evidenceReference],
  });
  assert.ok(result.candidate);

  const rows = store.db.prepare(
    "SELECT operation, status, safe_preview FROM runtime_trace_events WHERE component_id='memory.acquisition' AND session_id=? ORDER BY id",
  ).all(identity.session) as Array<{ operation: string; status: string; safe_preview: string | null }>;
  const received = rows.find((row) => row.operation === "event_received");
  const evidence = rows.find((row) => row.operation === "evidence");
  assert.ok(received);
  assert.ok(evidence);
  assert.equal(JSON.parse(received.safe_preview ?? "{}").has_evidence, true);
  assert.equal(evidence.status, "SUCCEEDED");
  const evidencePreview = JSON.parse(evidence.safe_preview ?? "{}") as Record<string, unknown>;
  assert.equal(evidencePreview.evidence_reference_hash?.toString().startsWith("sha256:"), true);
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(secret, "u"));
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(evidenceReference, "u"));
});
