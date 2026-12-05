import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { callTool, publishLinkedExperienceMemory, type ToolContext } from "../src/mcp/tools.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("experience-origin event survives reopen and is delivered once", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-experience-memory-exchange-"));
  const path = join(directory, "exchange.sqlite");
  const identity = { project: "experience-exchange", root: directory, session: "trusted-session" };
  try {
    const firstDb = new DatabaseSync(path);
    const firstOutbox = new BaeMemoryOutbox(firstDb);
    const firstBridge = new BaeMemoryBridge({ outbox: firstOutbox, identity });
    const event = firstBridge.publish({
      eventType: "decision_outcome",
      text: "Experience Brain observed a verified recovery strategy.",
      outcome: "success",
      sourceRef: "experience-outcome-1",
      originBrain: "experience",
      correlationId: "corr-experience-1",
      evidenceRefs: ["evidence-1"],
      idempotencyKey: "experience:outcome-1",
    });
    assert.equal(event.originBrain, "experience");
    assert.equal(firstOutbox.stats().pending, 1);
    firstDb.close();

    const secondDb = new DatabaseSync(path);
    const secondOutbox = new BaeMemoryOutbox(secondDb);
    const received: string[] = [];
    const core = {
      acquire: () => {
        received.push("experience-outcome-1");
        return { candidate: null, candidateStored: false, canonical: null, disposition: "REVIEW", reason: "test" };
      },
    } as never;
    const secondBridge = new BaeMemoryBridge({ outbox: secondOutbox, identity, core });
    assert.deepEqual(secondBridge.drain({ maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
    assert.deepEqual(received, ["experience-outcome-1"]);
    assert.deepEqual(secondBridge.drain({ maxAttempts: 1 }), { delivered: 0, retried: 0, quarantined: 0 });
    assert.equal(secondOutbox.stats().delivered, 1);
    secondDb.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("experience-origin duplicate event is suppressed by scoped idempotency", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    const identity = { project: "experience-exchange", root: "C:/lab/exchange", session: "trusted-session" };
    const bridge = new BaeMemoryBridge({ outbox, identity });
    const input = {
      eventType: "decision_outcome" as const,
      text: "The same verified outcome.",
      outcome: "success" as const,
      sourceRef: "experience-outcome-duplicate",
      originBrain: "experience" as const,
      idempotencyKey: "experience:duplicate",
    };
    const first = bridge.publish(input);
    const second = bridge.publish(input);
    assert.equal(first.eventId, second.eventId);
    assert.equal(outbox.stats().pending, 1);
  } finally {
    db.close();
  }
});

test("experience observation uses a checkpoint event and preserves evidence", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const outbox = new BaeMemoryOutbox(db);
    const bridge = new BaeMemoryBridge({
      outbox,
      identity: { project: "experience-observe", root: "C:/lab/observe", session: "session-observe" },
    });
    const event = bridge.publishExperienceOutcome({
      outcome: "OBSERVATION",
      traceId: "trace-observe",
      sourceRef: "trace-observe",
      text: "Recorded evidence-backed observation",
      evidenceRefs: ["evidence-observe"],
    });
    assert.equal(event.eventType, "checkpoint");
    assert.deepEqual(event.evidenceRefs, ["evidence-observe"]);
    assert.equal(event.originBrain, "experience");
  } finally {
    db.close();
  }
});

test("MCP brain_outcome does not publish an unverified caller claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-experience-mcp-exchange-"));
  const primaryPath = join(directory, "primary.sqlite");
  const experiencePath = join(directory, "experience.sqlite");
  const root = join(directory, "project");
  const primary = openMigratedStore({ path: primaryPath });
  const experience = openExperienceStore({ path: experiencePath, root });
  let published = 0;
  try {
    const recommendation = recommendExperienceStrategy({
      task: "Inspect a bounded configuration path",
      project: "experience-exchange",
      root,
      scope: "PROJECT",
      task_id: "exchange-task",
      plan_id: "exchange-plan",
      investigation_id: "exchange-investigation",
      session_id: "exchange-session",
      currentRevision: "exchange-revision",
      db: primary.db,
      policyDb: primary.db,
    }, experience);
    assert.equal(recommendation.status, "OK");
    const context: ToolContext = {
      db: () => primary.db,
      sessionId: "trusted-session",
      root,
      defaultProject: "experience-exchange",
      experienceStore: experience,
      experienceMemory: () => {
        published++;
        return { status: "ENQUEUED", eventId: "unexpected" };
      },
    };
    const result = callTool("codebase_experience", {
      operation: "brain_outcome",
      project: "experience-exchange",
      root,
      scope: "PROJECT",
      task: "Inspect a bounded configuration path",
      task_id: "exchange-task",
      plan_id: "exchange-plan",
      investigation_id: "exchange-investigation",
      current_revision: "exchange-revision",
      recommendation_id: recommendation.recommendation_id,
      strategy: recommendation.recommended_strategy,
      outcome: "PASS",
      source_event_id: "unverified-claim",
      evidence_ref: "caller-only-evidence",
      confirmed: true,
    }, context);
    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.status, "IGNORED");
    assert.equal(published, 0, "unverified outcome must not enter the durable exchange");
  } finally {
    primary.close();
    experience.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("MCP brain_observe publishes a recorded evidence-backed observation", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-experience-observe-exchange-"));
  const root = join(directory, "project");
  const primary = openMigratedStore({ path: join(directory, "primary.sqlite") });
  const experience = openExperienceStore({ path: join(directory, "experience.sqlite"), root });
  const published: Array<Record<string, unknown>> = [];
  try {
    const recommendation = recommendExperienceStrategy({
      task: "Inspect a bounded configuration path",
      project: "experience-observe-exchange",
      root,
      scope: "PROJECT",
      task_id: "observe-task",
      plan_id: "observe-plan",
      investigation_id: "observe-investigation",
      currentRevision: "observe-revision",
      db: primary.db,
      policyDb: primary.db,
    }, experience);
    assert.equal(recommendation.status, "OK");
    const context: ToolContext = {
      db: () => primary.db,
      sessionId: null,
      trustedHostSessionId: "trusted-session",
      coordinationSessionId: "trusted-session",
      root,
      defaultProject: "experience-observe-exchange",
      experienceStore: experience,
      experienceMemory: (input) => {
        published.push({ ...input.outcome, evidenceRefs: [...input.evidenceRefs] });
        return { status: "ENQUEUED", eventId: "experience-observe-event" };
      },
    };
    const result = callTool("codebase_experience", {
      operation: "brain_observe",
      project: "experience-observe-exchange",
      root,
      scope: "PROJECT",
      task: "Inspect a bounded configuration path",
      task_id: "observe-task",
      plan_id: "observe-plan",
      investigation_id: "observe-investigation",
      turn_id: "observe-turn",
      recommendation_id: recommendation.recommendation_id,
      current_revision: "observe-revision",
      actions: [{ kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: "observe-tool", subject_ref: "src/config.ts" }],
      evidence_refs: ["evidence-observe-1"],
    }, context);
    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured.status, "RECORDED", JSON.stringify(structured));
    assert.equal((structured.memory_exchange as Record<string, unknown>)?.status, "ENQUEUED");
    assert.equal(published.length, 1);
    assert.deepEqual(published[0]?.evidenceRefs, ["evidence-observe-1"]);
    assert.equal(published[0]?.outcome, "OBSERVATION");
  } finally {
    primary.close();
    experience.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verified Experience bridge publishes only linked evidence-backed outcomes", () => {
  const db = new DatabaseSync(":memory:");
  const published: Array<Record<string, unknown>> = [];
  const context: ToolContext = {
    db: () => db,
    sessionId: null,
    trustedHostSessionId: "trusted-session",
    root: "C:/lab/project",
    defaultProject: "experience-bridge",
    experienceMemory: (input) => {
      published.push({ ...input.outcome, evidenceRefs: [...input.evidenceRefs] });
      return { status: "ENQUEUED", eventId: "linked-event" };
    },
  };
  const linked = publishLinkedExperienceMemory(context, "experience-bridge", "C:/lab/project", {
    status: "LINKED",
    outcome: { accepted: true, outcome_id: "outcome-1", strategy: "TEST_FIRST", outcome: "SUCCESS", evidence_ref: "evidence-1" },
  }, "evidence-1");
  assert.equal(linked?.status, "ENQUEUED");
  assert.equal(published.length, 1);
  assert.deepEqual(published[0]?.evidenceRefs, ["evidence-1"]);

  const suppressed = publishLinkedExperienceMemory(context, "experience-bridge", "C:/lab/project", {
    status: "NOT_LINKED",
    outcome: { accepted: true, outcome: "SUCCESS", evidence_ref: "evidence-2" },
  }, "evidence-2");
  assert.equal(suppressed, undefined);
  assert.equal(published.length, 1);
  db.close();
});

test("verified Experience bridge refuses publication without trusted host or evidence", () => {
  const db = new DatabaseSync(":memory:");
  let published = 0;
  const context: ToolContext = {
    db: () => db,
    sessionId: "caller-session",
    root: "C:/lab/project",
    defaultProject: "experience-bridge",
    experienceMemory: () => { published += 1; return { status: "ENQUEUED", eventId: "unexpected" }; },
  };
  const unattributed = publishLinkedExperienceMemory(context, "experience-bridge", "C:/lab/project", {
    status: "LINKED",
    outcome: { accepted: true, outcome: "SUCCESS", evidence_ref: "evidence-3" },
  }, "evidence-3");
  assert.equal(unattributed?.status, "UNATTRIBUTED");
  const noEvidence = publishLinkedExperienceMemory({ ...context, trustedHostSessionId: "trusted-session" }, "experience-bridge", "C:/lab/project", {
    status: "LINKED",
    outcome: { accepted: true, outcome: "SUCCESS" },
  });
  assert.equal(noEvidence, undefined);
  assert.equal(published, 0);
  db.close();
});

test("verified Experience bridge refuses foreign project and root scopes", () => {
  const db = new DatabaseSync(":memory:");
  let published = 0;
  const context: ToolContext = {
    db: () => db,
    sessionId: null,
    trustedHostSessionId: "trusted-session",
    root: "C:/lab/project",
    defaultProject: "experience-bridge",
    experienceMemory: () => { published += 1; return { status: "ENQUEUED", eventId: "unexpected" }; },
  };
  const outcome = {
    status: "LINKED",
    outcome: { accepted: true, outcome: "SUCCESS", evidence_ref: "evidence-foreign" },
  };
  const foreignProject = publishLinkedExperienceMemory(context, "other-project", "C:/lab/project", outcome, "evidence-foreign");
  const foreignRoot = publishLinkedExperienceMemory(context, "experience-bridge", "C:/lab/other", outcome, "evidence-foreign");
  assert.equal(foreignProject?.status, "UNATTRIBUTED");
  assert.equal(foreignRoot?.status, "UNATTRIBUTED");
  assert.equal(published, 0);
  db.close();
});
