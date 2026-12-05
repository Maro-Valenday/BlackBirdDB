import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { compileContext, ensureContextSchema } from "../src/core/context-compiler.ts";
import { appendTemporalEvent, appendTemporalRelation, ensureTemporalKnowledgeSchema } from "../src/core/temporal-knowledge.ts";

function input(overrides: Record<string, unknown> = {}) {
  return {
    project: "temporal-test",
    plan_id: "plan-1",
    plan_revision: 1,
    task: { task_id: "task-1", description: "temporal context", acceptance: [] },
    analysis: { constraints: [], verification_plan: [], context_sources: {} },
    temporal_schema_available: true,
    ...overrides,
  } as any;
}

function temporalDatabase() {
  const db = new DatabaseSync(":memory:");
  ensureContextSchema(db);
  ensureTemporalKnowledgeSchema(db);
  return db;
}

function appendEvent(db: DatabaseSync, options: { project?: string; root?: string; session?: string; entityId: string; validAt: string; observedAt: string; key: string }): string {
  const result = appendTemporalEvent(db, {
    project: options.project ?? "temporal-test",
    root: options.root ?? "repo-root",
    session: options.session ?? "session-a",
    eventType: "SYMBOL_CHANGED",
    entityId: options.entityId,
    payload: { key: options.key },
    validAt: options.validAt,
    observedAt: options.observedAt,
    timeBasis: "VALID",
    evidenceState: "SUPPORTED",
    source: "test",
    provenance: { test: true },
    idempotencyKey: options.key,
  });
  assert.equal(result.kind, "CREATED");
  return String(result.event.event_id);
}

function appendRelation(db: DatabaseSync, options: { relationType: "AFFECTS" | "RELATED_TO"; from: string; to: string; validFrom: string; validUntil?: string | null; observedAt: string; root?: string; session?: string }): string {
  const result = appendTemporalRelation(db, {
    project: "temporal-test",
    root: options.root ?? "repo-root",
    session: options.session ?? "session-a",
    relationType: options.relationType,
    fromEntity: options.from,
    toEntity: options.to,
    validFrom: options.validFrom,
    validUntil: options.validUntil,
    observedAt: options.observedAt,
    timeBasis: "VALID",
    evidenceState: "CANDIDATE",
    provenance: { test: true },
  });
  return String(result.relation.relation_id);
}

test("temporal context is project scoped and preserves current/history markers", () => {
  const db = new DatabaseSync(":memory:"); ensureContextSchema(db);
  const result = compileContext(db, input({ temporal_facts: [
    { id: "current", project: "temporal-test", valid_at: "2026-01-01T00:00:00Z", observed_at: "2026-01-02T00:00:00Z", evidence_state: "VERIFIED" },
    { id: "history", project: "temporal-test", valid_until: "2025-01-01T00:00:00Z", recorded_at: "2025-01-02T00:00:00Z" },
    { id: "foreign", project: "other", valid_at: "2026-01-01T00:00:00Z" },
  ] }));
  const temporal = result.temporal_knowledge as any;
  assert.equal(temporal.status, "INCLUDED");
  assert.deepEqual(temporal.facts.map((row: any) => row.id), ["current", "history"]);
  assert.equal(temporal.facts[0].temporal_state, "CURRENT");
  assert.equal(temporal.facts[1].temporal_state, "HISTORICAL");
  db.close();
});

test("temporal rows fail closed when schema is unavailable and trim before legacy context", () => {
  const db = new DatabaseSync(":memory:"); ensureContextSchema(db);
  const result = compileContext(db, input({ temporal_schema_available: false, temporal_facts: [{ id: "x", project: "temporal-test", valid_at: "2026-01-01T00:00:00Z" }] }));
  assert.equal((result.temporal_knowledge as any).status, "UNAVAILABLE");
  assert.match((result.warnings as string[]).join(" "), /schema was unavailable/i);
  db.close();
});

test("duplicate temporal ids are omitted and dependency registration is unique", () => {
  const db = new DatabaseSync(":memory:"); ensureContextSchema(db);
  const result = compileContext(db, input({ temporal_facts: [
    { id: "same", dependency_id: "dep-1", project: "temporal-test", valid_at: "2026-01-01T00:00:00Z" },
    { id: "same", dependency_id: "dep-1", project: "temporal-test", valid_at: "2026-01-01T00:00:00Z" },
  ] }));
  assert.equal((result.temporal_knowledge as any).facts.length, 1);
  assert.deepEqual((result.dependencies as string[]).filter((id) => id === "dep-1"), ["dep-1"]);
  db.close();
});

test("Context Compiler applies explicit entity, valid-time, observed-time and relation filters within project/root/session scope", () => {
  const db = temporalDatabase();
  const alphaOld = appendEvent(db, { entityId: "symbol:alpha", validAt: "2025-02-01T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", key: "alpha-old" });
  appendEvent(db, { entityId: "symbol:alpha", validAt: "2026-02-01T00:00:00Z", observedAt: "2026-03-01T00:00:00Z", key: "alpha-new" });
  appendEvent(db, { entityId: "symbol:beta", validAt: "2025-02-01T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", key: "beta-old" });
  appendEvent(db, { entityId: "symbol:alpha", validAt: "2025-02-01T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", key: "alpha-other-root", root: "repo-root-b" });
  appendEvent(db, { entityId: "symbol:alpha", validAt: "2025-02-01T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", key: "alpha-other-session", session: "session-b" });

  const alphaRelation = appendRelation(db, { relationType: "AFFECTS", from: "symbol:alpha", to: "error:old", validFrom: "2025-01-01T00:00:00Z", validUntil: "2025-12-31T00:00:00Z", observedAt: "2025-03-01T00:00:00Z" });
  appendRelation(db, { relationType: "RELATED_TO", from: "symbol:alpha", to: "memory:new", validFrom: "2026-01-01T00:00:00Z", observedAt: "2026-02-01T00:00:00Z" });
  appendRelation(db, { relationType: "AFFECTS", from: "symbol:beta", to: "error:beta", validFrom: "2025-01-01T00:00:00Z", validUntil: "2025-12-31T00:00:00Z", observedAt: "2025-03-01T00:00:00Z" });
  appendRelation(db, { relationType: "AFFECTS", from: "symbol:alpha", to: "error:other-root", validFrom: "2025-01-01T00:00:00Z", validUntil: "2025-12-31T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", root: "repo-root-b" });
  appendRelation(db, { relationType: "AFFECTS", from: "symbol:alpha", to: "error:other-session", validFrom: "2025-01-01T00:00:00Z", validUntil: "2025-12-31T00:00:00Z", observedAt: "2025-03-01T00:00:00Z", session: "session-b" });

  const result = compileContext(db, input({
    temporal_db: db,
    analysis: { constraints: [], verification_plan: [], context_sources: { temporal_knowledge: {
      root: "repo-root", session_id: "session-a", entity_id: "symbol:alpha", relation_type: "AFFECTS",
      as_of: "2025-06-01T00:00:00Z", observed_as_of: "2025-03-15T00:00:00Z", max_rows: 8,
    } } },
  }));
  const temporal = result.temporal_knowledge as any;
  assert.equal(temporal.status, "INCLUDED");
  assert.deepEqual(temporal.facts.map((row: any) => row.event_id), [alphaOld]);
  assert.deepEqual(temporal.relations.map((row: any) => row.relation_id), [alphaRelation]);
  db.close();
});

test("Context Compiler preserves the 128-row and include-history defaults and accepts stricter limits", () => {
  const db = temporalDatabase();
  for (let index = 0; index < 130; index += 1) {
    appendEvent(db, { entityId: "symbol:bulk", validAt: "2026-01-01T00:00:00Z", observedAt: "2026-01-01T00:00:00Z", key: `bulk-${index}` });
  }
  appendRelation(db, { relationType: "RELATED_TO", from: "symbol:history", to: "memory:one", validFrom: "2025-01-01T00:00:00Z", observedAt: "2025-01-01T00:00:00Z" });
  appendRelation(db, { relationType: "RELATED_TO", from: "symbol:history", to: "memory:one", validFrom: "2026-01-01T00:00:00Z", observedAt: "2026-01-01T00:00:00Z" });
  const analysis = (options: Record<string, unknown> = {}) => ({ constraints: [], verification_plan: [], context_sources: { temporal_knowledge: { root: "repo-root", session_id: "session-a", entity_id: "symbol:bulk", ...options } } });

  const defaults = compileContext(db, input({ temporal_db: db, max_bytes: 100_000, analysis: analysis() })).temporal_knowledge as any;
  assert.ok(defaults.facts.length > 0 && defaults.facts.length <= 128);
  const historyDefaults = compileContext(db, input({ temporal_db: db, analysis: analysis({ entity_id: "symbol:history" }) })).temporal_knowledge as any;
  assert.equal(historyDefaults.relations.length, 2);
  assert.equal(historyDefaults.relations.filter((row: any) => row.status === "ACTIVE").length, 1);
  assert.equal(historyDefaults.relations.some((row: any) => row.status === "SUPERSEDED"), true);

  const stricter = compileContext(db, input({ temporal_db: db, analysis: analysis({ entity_id: "symbol:history", max_rows: 1, include_history: false }) })).temporal_knowledge as any;
  assert.equal(stricter.facts.length, 0);
  assert.equal(stricter.relations.length, 1);
  assert.equal(stricter.relations[0].status, "ACTIVE");
  db.close();
});

test("context budget trimming marks temporal traversal results as incomplete", () => {
  const db = temporalDatabase();
  for (let index = 0; index < 40; index += 1) {
    appendRelation(db, { relationType: "RELATED_TO", from: "symbol:budget", to: `memory:${index}`, validFrom: "2026-01-01T00:00:00Z", observedAt: "2026-01-01T00:00:00Z" });
  }
  const result = compileContext(db, input({
    temporal_db: db,
    max_bytes: 1_000,
    analysis: { constraints: [], verification_plan: [], context_sources: { temporal_knowledge: { root: "repo-root", session_id: "session-a", entity_id: "symbol:budget", max_rows: 64 } } },
  })) as any;
  assert.ok(result.omitted_sources.some((row: any) => row.source === "temporal_knowledge.relations" && row.reason === "context_budget"));
  assert.equal(result.temporal_knowledge.traversal.relations_truncated, true);
  assert.ok(result.warnings.some((warning: string) => /context byte budget/u.test(warning)));
  db.close();
});

test("empty temporal query metadata participates in revision and context identity", () => {
  const db = temporalDatabase();
  const compile = (max_depth: number) => compileContext(db, input({
    temporal_db: db,
    analysis: { constraints: [], verification_plan: [], context_sources: { temporal_knowledge: { root: "repo-root", session_id: "session-a", entity_id: "symbol:empty", max_depth } } },
  })) as any;
  const shallow = compile(1);
  const deeper = compile(3);
  assert.equal(shallow.temporal_knowledge.facts.length, 0);
  assert.equal(shallow.temporal_knowledge.relations.length, 0);
  assert.equal(shallow.temporal_knowledge.traversal.max_depth, 1);
  assert.equal(deeper.temporal_knowledge.traversal.max_depth, 3);
  assert.notEqual(shallow.temporal_knowledge.revision, deeper.temporal_knowledge.revision);
  assert.notEqual(shallow.source_revision, deeper.source_revision);
  assert.notEqual(shallow.context_id, deeper.context_id);
  assert.ok(shallow.omitted_sources.some((row: any) => row.source === "temporal_knowledge" && row.reason === "no_matching_records"));
  db.close();
});

test("malformed temporal query options are rejected with the compiler argument error", () => {
  const db = temporalDatabase();
  const cases: Array<Record<string, unknown>> = [
    { include_history: "true" },
    { max_rows: 0 },
    { max_rows: 129 },
    { max_depth: 1.5 },
    { max_depth: 4 },
    { max_depth: 2 },
    { relation_type: "UNSUPPORTED" },
    { as_of: "not-a-date" },
    { observed_as_of: 17 },
  ];
  for (const options of cases) {
    assert.throws(() => compileContext(db, input({
      temporal_db: db,
      analysis: { constraints: [], verification_plan: [], context_sources: { temporal_knowledge: { root: "repo-root", session_id: "session-a", ...options } } },
    })), (error: any) => error?.code === "AI_PANIC_ARGUMENT_INVALID");
  }
  db.close();
});
