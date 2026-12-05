import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { projectCodebaseMapRefresh, projectExperienceObservation, projectMemoryRecordEvent } from "../src/core/temporal-projectors.ts";
import { ensureTemporalKnowledgeSchema, queryTemporalKnowledge, temporalStats } from "../src/core/temporal-knowledge.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate } from "../src/core/store.ts";

function temporalDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  ensureTemporalKnowledgeSchema(db);
  return db;
}

test("codebase projector creates scoped events and relations and replays idempotently", () => {
  const db = temporalDb();
  const input = {
    project: "project-a", root: "/workspace/a", session: "session-a", revision: "r1",
    stats: { freshness_check: { freshness: "current_at_check", changed_or_unindexed_files: 0 } },
    changedSymbols: [{ id: "src/a.ts:run", change: "changed" }],
    changedRelations: [{ id: "edge-a", from: "symbol:src/a.ts:run", to: "symbol:src/b.ts:parse", relationType: "calls", evidence: "static_imported_call", confidence: "static", change: "changed" }],
    observedAt: "2026-01-01T00:00:00Z",
  };
  const first = projectCodebaseMapRefresh(db, input);
  const second = projectCodebaseMapRefresh(db, input);
  assert.equal(first.events.length, 3);
  assert.equal(first.relations.length, 2, "each dependency-change event is scoped to both code endpoints");
  assert.equal(second.events.every((row: any) => row.kind === "DUPLICATE"), true);
  const dependency = queryTemporalKnowledge(db, { project: "project-a", root: "/workspace/a", session: "session-a" }).events
    .find((row) => row.event_type === "DEPENDENCY_CHANGED");
  assert.ok(dependency);
  const payload = JSON.parse(String(dependency.payload_json)) as Record<string, unknown>;
  assert.equal(payload.relationType, "calls");
  assert.equal(payload.change, "changed");
  assert.equal(payload.confidence, "static");
  assert.equal(payload.evidence, "static_imported_call");
  assert.equal(temporalStats(db, "project-a", "/workspace/a", "session-a").events, 3);
  assert.equal(temporalStats(db, "project-a", "/workspace/a", "session-a").relations, 2);
  assert.equal(temporalStats(db, "project-a", "/workspace/a", "session-a").activeEvents, 3);
  assert.equal(temporalStats(db, "project-a", "/workspace/a", "session-a").activeRelations, 2);
  assert.equal(temporalStats(db, "other", "/workspace/a", "session-a").events, 0);
  db.close();
});

test("partial CodeGraph evidence stays UNKNOWN while relations remain CANDIDATE", () => {
  const db = temporalDb();
  const result = projectCodebaseMapRefresh(db, {
    project: "p", root: "/r", session: "s", revision: "partial-1",
    stats: { freshness_check: { freshness: "stale", changed_or_unindexed_files: 2 } },
    changedSymbols: [{ id: "src/a.ts:run", change: "created" }],
    changedRelations: [{ from: "symbol:a", to: "symbol:b" }],
  });
  const rows = queryTemporalKnowledge(db, { project: "p", root: "/r", session: "s" });
  assert.ok(rows.events.every((row) => row.evidence_state === "UNKNOWN"));
  assert.ok(rows.relations.every((row) => row.evidence_state === "CANDIDATE"));
  assert.equal((result.events[0] as any).event.evidence_state, "UNKNOWN");
  db.close();
});

test("memory and experience projectors preserve provenance and refuse causal promotion from weak outcomes", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  ensureTemporalKnowledgeSchema(db);
  const saved = saveRecord(db, { project: "p", kind: "fact", title: "anchor", body: "isolated projector anchor" }).record;
  const memory = projectMemoryRecordEvent(db, { project: "p", root: "/r", session: "s", recordId: saved.id, eventType: "MEMORY_CREATED", evidenceRefs: ["test:record"] });
  assert.equal((memory as any).event.source, "memory-record");
  const weak = projectExperienceObservation(db, { project: "p", root: "/r", session: "s", eventId: "exp-weak", outcome: "UNKNOWN", outcomeId: "outcome-1", evidenceRefs: ["test:weak"] });
  assert.equal((weak.event as any).event.evidence_state, "CANDIDATE");
  assert.equal(weak.relation, undefined);
  const strong = projectExperienceObservation(db, { project: "p", root: "/r", session: "s", eventId: "exp-strong", outcome: "PASS", outcomeId: "outcome-2", evidenceState: "VERIFIED", evidenceRefs: ["test:run"], provenance: { run: "isolated" } });
  assert.equal((strong.event as any).event.evidence_state, "VERIFIED");
  assert.equal((strong.relation as any).relation.relation_type, "RESULTED_IN");
  assert.equal((strong.relation as any).relation.provenance_json.includes("experience-brain"), true);
  db.close();
});

test("temporal query isolates project, root and session and exposes history when requested", () => {
  const db = temporalDb();
  projectCodebaseMapRefresh(db, { project: "p", root: "/r", session: "s1", revision: "one", stats: {}, changedSymbols: [] });
  projectCodebaseMapRefresh(db, { project: "p", root: "/r", session: "s2", revision: "two", stats: {}, changedSymbols: [] });
  projectCodebaseMapRefresh(db, { project: "q", root: "/r", session: "s1", revision: "three", stats: {}, changedSymbols: [] });
  assert.equal(queryTemporalKnowledge(db, { project: "p", root: "/r", session: "s1" }).events.length, 1);
  assert.equal(queryTemporalKnowledge(db, { project: "p", root: "/r", session: "s2" }).events.length, 1);
  assert.equal(queryTemporalKnowledge(db, { project: "q", root: "/r", session: "s1" }).events.length, 1);
  assert.equal(queryTemporalKnowledge(db, { project: "p", root: "/r", session: "s1", includeHistory: true }).events.length, 1);
  db.close();
});
