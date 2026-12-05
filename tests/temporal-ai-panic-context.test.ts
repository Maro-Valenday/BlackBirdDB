import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  analyzePrompt,
  compilePlanContext,
  createPlan,
  openAiPanicStore,
  saveAnalysis,
} from "../src/core/ai-panic.ts";
import { appendTemporalEvent, ensureTemporalKnowledgeSchema } from "../src/core/temporal-knowledge.ts";

test("AI Panic compile_context opts into temporal retrieval only for explicit analysis scope", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-temporal-context-plan-"));
  const store = openAiPanicStore({
    path: join(root, "panic.sqlite"),
    env: { BLACKBIRD_DB: join(root, "primary.sqlite") },
    cwd: root,
  });
  try {
    ensureTemporalKnowledgeSchema(store.db);
    const analysis = analyzePrompt({
      prompt: "Implement a bounded temporal context change.",
      project: "temporal-plan",
      context_sources: {
        session_id: "session-1",
        temporal_knowledge: { auto: true, session_id: "session-1" },
      },
    });
    saveAnalysis(store, analysis);
    const plan = createPlan(store, { analysis_id: analysis.analysis_id, project: "temporal-plan" });
    const task = (plan.tasks as Array<Record<string, unknown>>)[0];
    assert.equal(typeof task?.task_id, "string");
    appendTemporalEvent(store.db, {
      project: "temporal-plan",
      root: root,
      session: "session-1",
      eventType: "TASK_STARTED",
      entityId: "task:temporal",
      validAt: "2026-01-01T00:00:00Z",
      observedAt: "2026-01-02T00:00:00Z",
      evidenceState: "SUPPORTED",
      idempotencyKey: "temporal-plan-event",
    });
    const compiled = compilePlanContext(store, {
      plan_id: String(plan.plan_id),
      task_id: String(task.task_id),
      project: "temporal-plan",
      root,
    }) as Record<string, unknown>;
    const temporal = compiled.temporal_knowledge as Record<string, unknown>;
    assert.equal(temporal.status, "INCLUDED");
    assert.equal((temporal.facts as Array<Record<string, unknown>>).length, 1);
    assert.equal((temporal.facts[0] as Record<string, unknown>).project, "temporal-plan");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test("legacy AI Panic analyses keep temporal retrieval omitted", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-temporal-context-legacy-"));
  const store = openAiPanicStore({
    path: join(root, "panic.sqlite"),
    env: { BLACKBIRD_DB: join(root, "primary.sqlite") },
    cwd: root,
  });
  try {
    ensureTemporalKnowledgeSchema(store.db);
    const analysis = analyzePrompt({ prompt: "Implement a legacy context task.", project: "legacy-plan" });
    saveAnalysis(store, analysis);
    const plan = createPlan(store, { analysis_id: analysis.analysis_id, project: "legacy-plan" });
    const task = (plan.tasks as Array<Record<string, unknown>>)[0];
    const compiled = compilePlanContext(store, {
      plan_id: String(plan.plan_id),
      task_id: String(task.task_id),
      project: "legacy-plan",
      root,
    }) as Record<string, unknown>;
    assert.equal((compiled.temporal_knowledge as Record<string, unknown>).status, "OMITTED");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
