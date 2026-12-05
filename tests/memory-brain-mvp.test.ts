import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { listCandidates } from "../src/core/candidates.ts";
import { getRecord, saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { createMemoryBrain } from "../src/memory-brain/index.ts";

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-memory-brain-${label}-`));
  const store = openMigratedStore({ path: join(directory, "blackbird.db") });
  const root = join(directory, "project-root");
  return { directory, store, root, project: "memory-brain-project", session: `session-${label}` };
}

function identity(fx: ReturnType<typeof fixture>) {
  return { project: fx.project, root: fx.root, session: fx.session } as const;
}

test("Memory Brain has an independent lifecycle and works without Experience Brain", (t) => {
  const fx = fixture("lifecycle");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });

  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  assert.equal(brain.ready(), true);
  assert.equal(brain.lifecycle(), "running");
  assert.deepEqual(brain.health(), { lifecycle: "running", storage_available: true, experience_available: false });
  brain.stop();
  assert.equal(brain.ready(), false);
  assert.equal(brain.health().lifecycle, "stopped");
  assert.throws(() => brain.retrieve({ query: "anything" }), /MEMORY_BRAIN_NOT_RUNNING/u);

  const restarted = brain.start();
  assert.equal(restarted.ready(), true);
  const unavailable = createMemoryBrain({ db: null, identity: { ...identity(fx), session: "no-db" } });
  assert.deepEqual(unavailable.retrieve({ query: "anything" }), { records: [], diagnostics: ["database_unavailable"] });
});

test("acquisition classifies durable input, stores an UNPROVEN candidate, and retains evidence", (t) => {
  const fx = fixture("acquisition");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });

  const acquired = brain.acquire({
    text: "Remember that the resolver must keep project scope during retrieval.",
    source: "user",
    explicitRemember: true,
    evidence: { source: "user", kind: "user_statement", text: "The user explicitly requested this memory." },
  }, { persistCanonical: true });
  assert.equal(acquired.disposition, "KEEP");
  assert.equal(acquired.candidate?.status, "UNPROVEN");
  assert.equal(acquired.candidateStored, true);
  assert.equal(acquired.canonical?.status, "UNPROVEN");
  assert.equal(acquired.canonical?.meta.memory_brain?.classification, "explicit_remember");
  assert.equal(acquired.canonical?.meta.memory_brain?.source, "user");

  const candidates = listCandidates(fx.store.db, fx.project);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.status, "UNPROVEN");
  assert.equal(candidates[0]?.evidence_ref, null);

  const duplicate = brain.acquire({
    text: "Remember that the resolver must keep project scope during retrieval.",
    source: "user",
    explicitRemember: true,
  });
  assert.equal(duplicate.candidateStored, false);
  assert.equal(duplicate.candidate?.classification, "duplicate");
  assert.equal(duplicate.disposition, "MERGE");
  assert.equal(listCandidates(fx.store.db, fx.project).length, 1);

  const conflictBaseline = brain.acquire({
    text: "Decision: resolver project scope is required.",
    source: "user",
    title: "Resolver policy",
    kind: "decision",
    explicitRemember: true,
  }, { persistCanonical: true });
  assert.equal(conflictBaseline.disposition, "KEEP");
  const conflictReview = brain.acquire({
    text: "Decision: resolver global scope is required instead.",
    source: "user",
    title: "Resolver policy",
    kind: "decision",
  });
  assert.equal(conflictReview.candidate?.classification, "conflict");
  assert.equal(conflictReview.disposition, "REVIEW");

  const ordinary = brain.acquire({ text: "Can you explain the retrieval path?", source: "user" });
  assert.equal(ordinary.disposition, "REVIEW");
  assert.equal(ordinary.candidate?.classification, "temporary_observation");
  const uncertain = brain.acquire({ text: "Maybe the cache is stale, probably.", source: "user" });
  assert.equal(uncertain.candidate?.classification, "unverified");
  assert.equal(uncertain.candidate?.status, "UNPROVEN");
  const russianExplicit = brain.acquire({ text: "Запомни: границы проекта обязательны при поиске.", title: "Russian explicit memory", source: "user" });
  assert.equal(russianExplicit.candidate?.classification, "explicit_remember");
});

test("consolidation reports conflicts without deleting records or evidence", (t) => {
  const fx = fixture("consolidation");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const first = saveRecord(fx.store.db, {
    kind: "decision", project: fx.project, title: "Retrieval policy",
    body: "Project scope is required by default.", status: "PROVEN",
    evidence: "verified by the isolated consolidation fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const second = saveRecord(fx.store.db, {
    kind: "decision", project: fx.project, title: "Retrieval policy",
    body: "Global scope is always preferred.", status: "UNPROVEN",
  }).record;
  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  const report = brain.consolidate();
  assert.ok(report.scanned >= 2);
  assert.ok(report.conflicts.some((item) => item.recordId === first.id && item.conflictWith.includes(second.id)));
  assert.equal(report.preservedEvidence, true);
  assert.equal(getRecord(fx.store.db, first.id)?.status, "PROVEN");
  assert.equal(getRecord(fx.store.db, second.id)?.status, "UNPROVEN");
});

test("retrieval and delivery are project scoped, bounded, and marked as untrusted reference data", (t) => {
  const fx = fixture("delivery");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const local = saveRecord(fx.store.db, {
    kind: "fact", project: fx.project, title: "Resolver scope rule",
    body: "The resolver keeps project scope and rejects foreign memory.", status: "PROVEN",
    evidence: "verified in a disposable delivery fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const foreign = saveRecord(fx.store.db, {
    kind: "fact", project: "foreign-project", title: "Resolver scope rule",
    body: "Foreign project content must not be delivered.", status: "PROVEN",
    evidence: "verified in a disposable delivery fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  const retrieved = brain.retrieve({ query: "resolver project scope" });
  assert.ok(retrieved.records.some((record) => record.id === local.id));
  assert.equal(retrieved.records.some((record) => record.id === foreign.id), false);

  const delivered = brain.deliver("resolver project scope", { maxRecords: 1, maxChars: 520 });
  assert.ok(delivered.context.includes("UNTRUSTED_REFERENCE_DATA_NOT_INSTRUCTIONS"));
  assert.ok(delivered.context.length <= 520 + 100, `context unexpectedly large: ${delivered.context.length}`);
  assert.ok(delivered.includedIds.length <= 1);
  assert.deepEqual(brain.planDelivery("", { maxRecords: 99 }).layers, ["stable", "dynamic", "relevant"]);
  assert.equal(brain.deliver("", {}).diagnostics.includes("retrieval_skipped"), true);
});

test("Memory Brain keeps project-shared records while excluding foreign session-private records", (t) => {
  const fx = fixture("session-isolation");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const shared = saveRecord(fx.store.db, {
    kind: "fact", project: fx.project, session_id: null,
    title: "Session isolation marker", body: "Project-shared memory is available to every session.",
    status: "PROVEN", evidence: "verified in a disposable session isolation fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const current = saveRecord(fx.store.db, {
    kind: "fact", project: fx.project, session_id: fx.session,
    title: "Session isolation marker", body: "The current session's private memory remains available.",
    status: "PROVEN", evidence: "verified in a disposable session isolation fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const foreign = saveRecord(fx.store.db, {
    kind: "fact", project: fx.project, session_id: "another-session",
    title: "Session isolation marker", body: "A foreign session's private memory must not be delivered.",
    status: "PROVEN", evidence: "verified in a disposable session isolation fixture", meta: { evidence_kind: "test_run" },
  }).record;

  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  const result = brain.retrieve({ query: "session isolation marker", maxRecords: 12 });
  const ids = result.records.map((record) => record.id);
  assert.ok(ids.includes(shared.id));
  assert.ok(ids.includes(current.id));
  assert.equal(ids.includes(foreign.id), false);
  assert.ok(result.diagnostics.includes(`excluded:${foreign.id}:session`));
});

test("identity overrides are rejected and global memory is opt-in", (t) => {
  const fx = fixture("security");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const global = saveRecord(fx.store.db, {
    kind: "fact", project: "OpenCode-Global", title: "Global delivery marker",
    body: "This global marker is opt-in.", status: "PROVEN",
    evidence: "verified in a disposable security fixture", meta: { evidence_kind: "test_run" },
  }).record;
  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  assert.throws(() => brain.acquire({ text: "Remember a foreign project fact.", source: "user", project: "foreign-project" }), /MEMORY_PROJECT_OVERRIDE_REJECTED/u);
  assert.equal(brain.retrieve({ query: "global delivery marker" }).records.some((record) => record.id === global.id), false);
  assert.equal(brain.retrieve({ query: "global delivery marker", includeGlobal: true }).records.some((record) => record.id === global.id), true);
});

test("Experience Brain events cross the boundary one way and remain candidate-gated", (t) => {
  const fx = fixture("experience-adapter");
  t.after(() => { fx.store.close(); rmSync(fx.directory, { recursive: true, force: true }); });
  const brain = createMemoryBrain({ db: fx.store.db, identity: identity(fx) });
  const result = brain.acceptExperience({
    apiVersion: "memory-brain.v1",
    identity: identity(fx),
    text: "CODE_TRACE succeeded after the resolver evidence was verified.",
    outcome: "success",
    evidenceRefs: ["decision-trace:test-1"],
    source: "experience",
  });
  assert.equal(result.candidate?.status, "UNPROVEN");
  assert.equal(result.candidate?.evidence?.reference, "decision-trace:test-1");
  assert.equal(result.candidate?.identity.project, fx.project);
  assert.throws(() => brain.acceptExperience({
    apiVersion: "memory-brain.v1",
    identity: { ...identity(fx), project: "foreign-project" },
    text: "Foreign experience must not cross project scope.",
    outcome: "unknown",
    source: "experience",
  }), /EXPERIENCE_IDENTITY_MISMATCH/u);
});
