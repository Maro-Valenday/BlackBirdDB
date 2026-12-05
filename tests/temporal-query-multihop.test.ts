import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { compileContext, ensureContextSchema } from "../src/core/context-compiler.ts";
import {
  appendTemporalEvent,
  appendTemporalRelation,
  ensureTemporalKnowledgeSchema,
  queryTemporalKnowledge,
  type TemporalRelationType,
} from "../src/core/temporal-knowledge.ts";

const PROJECT = "temporal-multihop-project";
const ROOT = "repo-root-a";
const SESSION = "session-a";

function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  ensureContextSchema(db);
  ensureTemporalKnowledgeSchema(db);
  return db;
}

function addEvent(db: DatabaseSync, entityId: string, options: {
  project?: string;
  root?: string;
  session?: string;
  validAt?: string;
  observedAt?: string;
  key?: string;
} = {}): string {
  const result = appendTemporalEvent(db, {
    project: options.project ?? PROJECT,
    root: options.root ?? ROOT,
    session: options.session ?? SESSION,
    eventType: "SYMBOL_CHANGED",
    entityId,
    payload: { entityId },
    validAt: options.validAt ?? "2025-01-01T00:00:00Z",
    observedAt: options.observedAt ?? "2025-01-02T00:00:00Z",
    evidenceState: "SUPPORTED",
    source: "isolated-test",
    provenance: { test: true },
    idempotencyKey: options.key ?? `event:${options.project ?? PROJECT}:${options.root ?? ROOT}:${options.session ?? SESSION}:${entityId}`,
  });
  assert.equal(result.kind, "CREATED");
  return String(result.event.event_id);
}

function addRelation(db: DatabaseSync, from: string, to: string, options: {
  relationType?: TemporalRelationType;
  project?: string;
  root?: string;
  session?: string;
  validFrom?: string | null;
  validUntil?: string | null;
  observedAt?: string | null;
} = {}): string {
  const result = appendTemporalRelation(db, {
    project: options.project ?? PROJECT,
    root: options.root ?? ROOT,
    session: options.session ?? SESSION,
    relationType: options.relationType ?? "RELATED_TO",
    fromEntity: from,
    toEntity: to,
    validFrom: options.validFrom === undefined ? "2025-01-01T00:00:00Z" : options.validFrom,
    validUntil: options.validUntil,
    observedAt: options.observedAt === undefined ? "2025-01-02T00:00:00Z" : options.observedAt,
    evidenceState: "SUPPORTED",
    timeBasis: "VALID",
    provenance: { test: true },
  });
  return String(result.relation.relation_id);
}

function close(db: DatabaseSync): void {
  db.close();
}

test("bounded temporal traversal returns depth-2 and depth-3 relations and their event distance", () => {
  const db = createDb();
  try {
    for (const entity of ["symbol:a", "memory:b", "decision:c", "error:d"]) addEvent(db, entity);
    const first = addRelation(db, "symbol:a", "memory:b");
    const second = addRelation(db, "decision:c", "memory:b");
    const third = addRelation(db, "decision:c", "error:d");

    const result = queryTemporalKnowledge(db, {
      project: PROJECT, root: ROOT, session: SESSION, entityId: "symbol:a", maxDepth: 3, maxRows: 16,
    }) as any;

    assert.deepEqual(new Set(result.relations.map((row: any) => row.relation_id)), new Set([first, second, third]));
    assert.deepEqual(new Map(result.relations.map((row: any) => [row.relation_id, row.graph_distance])), new Map([[first, 1], [second, 2], [third, 3]]));
    assert.deepEqual(new Map(result.events.map((row: any) => [row.entity_id, row.graph_distance])), new Map([["symbol:a", 0], ["memory:b", 1], ["decision:c", 2], ["error:d", 3]]));
    assert.deepEqual(result.traversal, {
      max_depth: 3,
      traversed_depth: 3,
      relations_truncated: false,
      events_truncated: false,
    });
  } finally {
    close(db);
  }
});

test("reverse traversal terminates on cycles and emits each relation once at its shortest discovered depth", () => {
  const db = createDb();
  try {
    const ab = addRelation(db, "node:a", "node:b");
    const bc = addRelation(db, "node:b", "node:c");
    const ca = addRelation(db, "node:c", "node:a");

    const result = queryTemporalKnowledge(db, {
      project: PROJECT, root: ROOT, session: SESSION, entityId: "node:c", maxDepth: 3, maxRows: 16,
    }) as any;

    assert.equal(result.relations.length, 3);
    assert.deepEqual(new Set(result.relations.map((row: any) => row.relation_id)), new Set([ab, bc, ca]));
    const distances = new Map(result.relations.map((row: any) => [row.relation_id, row.graph_distance]));
    assert.equal(distances.get(bc), 1, "incoming edge is found from the seed");
    assert.equal(distances.get(ca), 1, "outgoing edge is found from the seed");
    assert.equal(distances.get(ab), 2, "cycle does not re-emit a relation at a longer distance");
    assert.ok(result.traversal.traversed_depth <= 3);
  } finally {
    close(db);
  }
});

test("each hop preserves project, root, session, relation type, valid-time and observed-time filters", () => {
  const db = createDb();
  try {
    const allowedOne = addRelation(db, "seed", "allowed-1", { relationType: "AFFECTS", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    const allowedTwo = addRelation(db, "allowed-1", "allowed-2", { relationType: "AFFECTS", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    addRelation(db, "allowed-1", "wrong-relation", { relationType: "RELATED_TO", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    addRelation(db, "allowed-1", "future-valid", { relationType: "AFFECTS", validFrom: "2025-03-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    addRelation(db, "allowed-1", "late-observation", { relationType: "AFFECTS", validFrom: "2024-01-01T00:00:00Z", observedAt: "2025-03-01T00:00:00Z" });
    addRelation(db, "allowed-1", "other-root", { relationType: "AFFECTS", root: "repo-root-b", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    addRelation(db, "allowed-1", "other-session", { relationType: "AFFECTS", session: "session-b", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });
    addRelation(db, "allowed-1", "other-project", { relationType: "AFFECTS", project: "other-project", validFrom: "2024-01-01T00:00:00Z", observedAt: "2024-01-02T00:00:00Z" });

    const result = queryTemporalKnowledge(db, {
      project: PROJECT, root: ROOT, session: SESSION, entityId: "seed", relationType: "AFFECTS",
      asOf: "2025-01-01T00:00:00Z", observedAsOf: "2025-01-01T00:00:00Z", maxDepth: 3, maxRows: 20,
    }) as any;

    assert.deepEqual(new Set(result.relations.map((row: any) => row.relation_id)), new Set([allowedOne, allowedTwo]));
    assert.deepEqual(new Set(result.events.map((row: any) => row.entity_id)), new Set());
  } finally {
    close(db);
  }
});

test("row limits are applied to both result sets and report truncation", () => {
  const db = createDb();
  try {
    for (const entity of ["seed", "neighbor:1", "neighbor:2", "neighbor:3"]) addEvent(db, entity);
    addRelation(db, "seed", "neighbor:1");
    addRelation(db, "seed", "neighbor:2");
    addRelation(db, "seed", "neighbor:3");

    const result = queryTemporalKnowledge(db, {
      project: PROJECT, root: ROOT, session: SESSION, entityId: "seed", maxDepth: 1, maxRows: 2,
    }) as any;

    assert.ok(result.relations.length <= 2);
    assert.ok(result.events.length <= 2);
    assert.equal(result.traversal.relations_truncated, true);
    assert.equal(result.traversal.events_truncated, true);
  } finally {
    close(db);
  }
});

test("traversal rejects unsupported depth and depth greater than one without a seed entity", () => {
  const db = createDb();
  try {
    const scope = { project: PROJECT, root: ROOT, session: SESSION };
    for (const maxDepth of [0, 1.5, 4]) {
      assert.throws(() => queryTemporalKnowledge(db, { ...scope, entityId: "seed", maxDepth }), /MAX_DEPTH/u);
    }
    assert.throws(() => queryTemporalKnowledge(db, { ...scope, maxDepth: 2 }), /TRAVERSAL_SEED_REQUIRED/u);
  } finally {
    close(db);
  }
});

test("Context Compiler forwards bounded max_depth while keeping result scope isolated", () => {
  const db = createDb();
  try {
    const direct = addRelation(db, "symbol:seed", "memory:direct");
    const indirect = addRelation(db, "memory:direct", "decision:indirect");
    addRelation(db, "memory:direct", "foreign-root", { root: "repo-root-b" });
    addRelation(db, "memory:direct", "foreign-session", { session: "session-b" });

    const result = compileContext(db, {
      project: PROJECT,
      plan_id: "plan-multihop",
      plan_revision: 1,
      task: { task_id: "task-multihop", description: "Retrieve temporal neighbors", acceptance: [] },
      analysis: {
        constraints: [],
        verification_plan: [],
        context_sources: { temporal_knowledge: { root: ROOT, session_id: SESSION, entity_id: "symbol:seed", max_depth: 2, max_rows: 16 } },
      },
      temporal_db: db,
      temporal_schema_available: true,
      max_bytes: 20_000,
    }) as any;

    assert.equal(result.temporal_knowledge.status, "INCLUDED");
    assert.deepEqual(new Map(result.temporal_knowledge.relations.map((row: any) => [row.relation_id, row.graph_distance])), new Map([[direct, 1], [indirect, 2]]));
    assert.equal(result.temporal_knowledge.traversal.max_depth, 2);
    assert.deepEqual(result.temporal_knowledge.relations.map((row: any) => row.root), [ROOT, ROOT]);
    assert.deepEqual(result.temporal_knowledge.relations.map((row: any) => row.session), [SESSION, SESSION]);
  } finally {
    close(db);
  }
});

test("isolated temporal schema exposes an indexed reverse relation lookup", () => {
  const db = createDb();
  try {
    const indexes = db.prepare("PRAGMA index_list('bb_temporal_relations')").all() as Array<Record<string, unknown>>;
    assert.ok(indexes.some((index) => index.name === "bb_temporal_relations_to"));

    const plan = db.prepare(`EXPLAIN QUERY PLAN
      SELECT relation_id FROM bb_temporal_relations
      WHERE project=? AND root=? AND session=? AND to_entity=?
      ORDER BY recorded_at,relation_id LIMIT ?`).all(PROJECT, ROOT, SESSION, "target", 8) as Array<Record<string, unknown>>;
    assert.ok(plan.some((row) => String(row.detail).includes("bb_temporal_relations_to")), JSON.stringify(plan));
  } finally {
    close(db);
  }
});
