import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { appendTemporalEvent, appendTemporalRelation, ensureTemporalKnowledgeSchema, hasTemporalKnowledgeSchema, queryTemporalKnowledge } from "../src/core/temporal-knowledge.ts";

function db(): DatabaseSync { const d = new DatabaseSync(":memory:"); ensureTemporalKnowledgeSchema(d); return d; }

test("temporal schema is idempotent and event idempotency detects collisions", () => {
  const d = db(); ensureTemporalKnowledgeSchema(d); assert.equal(hasTemporalKnowledgeSchema(d), true);
  const input = { project: "p", root: "r", session: "s", eventType: "TASK_STARTED" as const, entityId: "task:1", payload: { ok: true }, idempotencyKey: "once" };
  assert.equal(appendTemporalEvent(d, input).kind, "CREATED"); assert.equal(appendTemporalEvent(d, input).kind, "DUPLICATE");
  assert.equal((appendTemporalEvent(d, { ...input, payload: { ok: false } }) as { kind: string }).kind, "COLLISION");
});

test("interval and causality gates, relation supersession and bounded query", () => {
  const d = db(); const e = appendTemporalEvent(d, { project: "p", root: "r", session: "s", eventType: "ERROR_OCCURRED", entityId: "error:1", idempotencyKey: "e1", validAt: "2020-01-01T00:00:00Z" });
  assert.throws(() => appendTemporalRelation(d, { project: "p", root: "r", session: "s", relationType: "RELATED_TO", fromEntity: "error:1", toEntity: "record:1", validFrom: "2021-01-01", validUntil: "2020-01-01" }));
  assert.throws(() => appendTemporalRelation(d, { project: "p", root: "r", session: "s", relationType: "CAUSES", fromEntity: "error:1", toEntity: "record:1" }));
  const r1 = appendTemporalRelation(d, { project: "p", root: "r", session: "s", relationType: "RELATED_TO", fromEntity: "error:1", toEntity: "record:1" });
  const r2 = appendTemporalRelation(d, { project: "p", root: "r", session: "s", relationType: "RELATED_TO", fromEntity: "error:1", toEntity: "record:1", evidenceState: "SUPPORTED" });
  assert.equal(r1.relation.revision, 1); assert.equal(r2.relation.revision, 2);
  assert.equal(queryTemporalKnowledge(d, { project: "p", root: "r", session: "s", maxRows: 1 }).events.length, 1); assert.ok(e);
});
