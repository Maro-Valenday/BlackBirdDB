import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildSessionStartContext } from "../src/core/automatic-context.ts";
import {
  CONTEXT_COMPACTION_BUDGET_BYTES,
  buildCompactionCandidate,
  coordinationRowsToCompactionEvents,
  mergeSubagentResult,
  publishCompactionCheckpoint,
  reconcileCompactionEvents,
  restoreCompactionContext,
  validateCompactionCandidate,
  type CompactionEvent,
} from "../src/core/context-compaction.ts";
import { loadTaskContext, saveTaskContext, type TaskContextInput } from "../src/core/task-context.ts";

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-context-compaction-${label}-`));
  const root = join(directory, "project");
  const stateDir = join(directory, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const value = true;\n", "utf8");
  const task: TaskContextInput = {
    project: `compaction-${label}`,
    root,
    session_id: "session-main",
    objective: "Preserve the original task objective.",
    acceptance_criteria: ["The compact state restores the task."],
    constraints: ["Keep the original history authoritative."],
    confirmed_facts: [],
    hypotheses: [{ text: "The event stream may contain unknown outcomes.", status: "UNPROVEN" }],
    rejected_hypotheses: [],
    completed_actions: [],
    checks: [],
    blockers: [],
    next_action: "Continue from the saved state.",
    changed_files: ["src/index.ts"],
  };
  return { directory, root, stateDir, task };
}

function event(h: ReturnType<typeof fixture>, id: string, sequence: number, kind: CompactionEvent["kind"], payload: Record<string, unknown>, status: CompactionEvent["status"] = "CONFIRMED"): CompactionEvent {
  return { id, sequence, kind, project: h.task.project, root: h.root, session_id: h.task.session_id, source: `test:${id}`, status, payload };
}

test("folds structured events, preserves trust states, deduplicates IDs, and isolates scope", (t) => {
  const h = fixture("fold");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const events = [
    event(h, "constraint-1", 1, "constraint", { text: "Do not migrate production." }),
    event(h, "pending-1", 2, "action_pending", { text: "Inspect the recovery boundary." }),
    event(h, "done-1", 3, "action_completed", { text: "Read the existing checkpoint implementation.", evidence_ref: "evidence-done-1" }),
    event(h, "decision-1", 4, "decision", { text: "Use the existing task sidecar." }, "UNPROVEN"),
    event(h, "check-1", 5, "check", { command: "isolated check", text: "fixture passed" }, "CONFIRMED"),
    event(h, "error-1", 6, "error", { text: "A live provider result is unavailable." }, "UNKNOWN"),
    event(h, "ref-1", 7, "reference", { reference_kind: "temporal", reference_id: "event_7" }, "UNPROVEN"),
    { ...event(h, "foreign", 8, "action_completed", { text: "foreign action" }), project: "other-project" },
    event(h, "done-1", 9, "action_completed", { text: "duplicate action" }),
  ];
  const folded = reconcileCompactionEvents(h.task, events);
  assert.equal(folded.applied_event_ids.includes("foreign"), false);
  assert.equal(folded.applied_event_ids.filter((id) => id === "done-1").length, 1);
  assert.ok(folded.omitted_events.includes("foreign"));
  assert.ok(folded.task.constraints.includes("Do not migrate production."));
  assert.ok(folded.task.completed_actions.some((row) => row.text.includes("existing checkpoint")));
  assert.ok(folded.task.blockers.some((row) => row.includes("live provider")));

  const candidate = buildCompactionCandidate({ task: h.task, events, references: [], dependency_fingerprint: "rev-1" });
  const validation = validateCompactionCandidate(candidate);
  assert.equal(validation.valid, true, JSON.stringify(validation));
  assert.ok(candidate.metadata.references.some((ref) => ref.id === "event_7" && ref.status === "UNPROVEN"));
  assert.ok(candidate.metadata.pending_actions.includes("Inspect the recovery boundary."));
  assert.ok(candidate.metadata.unresolved_errors.some((item) => item.includes("live provider")));
  assert.equal(candidate.metadata.dependency_fingerprint, "rev-1");
  assert.ok(Array.isArray((candidate.metadata as unknown as { decisions?: unknown }).decisions), "decisions remain a separate derived category");
  const decisions = (candidate.metadata as unknown as { decisions: Array<{ text: string; status: string }> }).decisions;
  assert.equal(decisions.find((item) => item.text.includes("existing task sidecar"))?.status, "UNPROVEN");
});

test("confirmed references require an explicit evidence reference and redact/bound event provenance", (t) => {
  const h = fixture("evidence-redaction");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const source = `source api_key=sk-secret-${"x".repeat(900)}`;
  const withoutEvidence = event(h, "confirmed-without-evidence", 1, "reference", { reference_kind: "memory", reference_id: "memory_1" }, "CONFIRMED");
  withoutEvidence.source = source;
  const withEvidence = event(h, "confirmed-with-evidence", 2, "reference", { reference_kind: "memory", reference_id: "memory_2", evidence_ref: "evidence_2" }, "CONFIRMED");
  const candidate = buildCompactionCandidate({ task: h.task, events: [withoutEvidence, withEvidence] });
  const first = candidate.metadata.references.find((ref) => ref.id === "memory_1");
  const second = candidate.metadata.references.find((ref) => ref.id === "memory_2");
  assert.equal(first?.status, "UNKNOWN");
  assert.equal(second?.status, "PROVEN");
  assert.ok(first?.provenance.includes("<redacted>"));
  assert.ok(!first?.provenance.includes("sk-secret"));
  assert.ok((first?.provenance.length ?? 0) <= 512);
});

test("unverified completion events remain pending and never become completed actions", (t) => {
  const h = fixture("unverified-completion");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const folded = reconcileCompactionEvents(h.task, [
    event(h, "unproven", 1, "action_completed", { text: "unproven result" }, "UNPROVEN"),
    event(h, "blocked", 2, "action_completed", { text: "blocked result" }, "BLOCKED"),
    event(h, "proven", 3, "action_completed", { text: "proven result", evidence_ref: "evidence-proven" }, "CONFIRMED"),
  ]);
  assert.equal(folded.task.completed_actions.some((row) => row.text === "unproven result"), false);
  assert.equal(folded.task.completed_actions.some((row) => row.text === "blocked result"), false);
  assert.equal(folded.task.completed_actions.some((row) => row.text === "proven result"), true);
  assert.ok((folded.task as TaskContextInput).blockers.some((row) => row.includes("Unverified completion: unproven result")));
  assert.ok((folded.task as TaskContextInput).blockers.some((row) => row.includes("Unverified completion: blocked result")));
});

test("existing coordination rows map through the bounded scoped event adapter", (t) => {
  const h = fixture("coordination-adapter");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const rows = [
    {
      event_id: "coord-completed", sequence: 4, session_id: h.task.session_id, event_type: "TASK_COMPLETED",
      source: "coordination-hook", status: "RESOLVED", evidence_classification: "CONFIRMED",
      payload_json: JSON.stringify({ payload: { task: "verified task", evidence_refs: ["evidence-4"] }, source: "coordination-hook", confidence: "CONFIRMED", evidence_refs: ["evidence-4"] }),
    },
    {
      event_id: "coord-foreign", sequence: 5, session_id: "other-session", event_type: "TASK_COMPLETED",
      source: "coordination-hook", status: "RESOLVED", evidence_classification: "CONFIRMED",
      payload_json: JSON.stringify({ payload: { task: "foreign task", evidence_refs: ["evidence-5"] }, confidence: "CONFIRMED", evidence_refs: ["evidence-5"] }),
    },
  ];
  const events = coordinationRowsToCompactionEvents(rows, h.task);
  assert.deepEqual(events.map((item) => item.id), ["coord-completed"]);
  assert.equal(events[0]?.kind, "action_completed");
  assert.equal(events[0]?.status, "CONFIRMED");
  assert.equal(events[0]?.payload.evidence_ref, "evidence-4");
});

test("incremental reconciliation uses the prior watermark while full reconciliation rebuilds derived state", (t) => {
  const h = fixture("watermark");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const first = buildCompactionCandidate({ task: h.task, events: [event(h, "one", 10, "action_pending", { text: "first pending" })] });
  const saved = saveTaskContext(first.task, { stateDir: h.stateDir });
  const incremental = reconcileCompactionEvents(h.task, [event(h, "one", 10, "action_completed", { text: "first pending" }), event(h, "two", 11, "action_pending", { text: "second pending" })], { mode: "incremental", previous: saved });
  assert.deepEqual(incremental.applied_event_ids, ["two"]);
  assert.ok(incremental.task.completed_actions.every((row) => !row.text.includes("first pending")));
  const full = reconcileCompactionEvents(h.task, [event(h, "one", 10, "action_completed", { text: "first pending", evidence_ref: "evidence-one" }), event(h, "two", 11, "action_pending", { text: "second pending" })], { mode: "full", previous: saved });
  assert.deepEqual(full.applied_event_ids, ["one", "two"]);
  assert.ok(full.task.completed_actions.some((row) => row.text.includes("first pending")));
});

test("publishes immutable metadata, rejects stale parents, and restores compact state", (t) => {
  const h = fixture("publish");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const candidate = buildCompactionCandidate({ task: h.task, events: [event(h, "pending", 1, "action_pending", { text: "pending after restart" })], dependency_fingerprint: "revision-a" });
  let fenceCalls = 0;
  assert.throws(() => publishCompactionCheckpoint(candidate, { stateDir: h.stateDir, coordination_fence: { claim_id: "claim-1", fencing_token: "fence-1", valid: () => { fenceCalls += 1; return false; } } }), /CONTEXT_COMPACTION_FENCE_INVALID/u);
  assert.equal(fenceCalls, 1);
  const first = publishCompactionCheckpoint(candidate, { stateDir: h.stateDir, current_dependency_fingerprint: "revision-a", coordination_fence: { claim_id: "claim-1", fencing_token: "fence-1", valid: () => true } });
  assert.equal(first.compaction?.validation_status, "VALID");
  assert.ok(first.compaction?.source_event_range.watermark === 1);
  assert.throws(() => publishCompactionCheckpoint(candidate, { stateDir: h.stateDir, current_dependency_fingerprint: "revision-a", coordination_fence: { claim_id: "claim-1", fencing_token: "fence-1", valid: () => true } }), /CONTEXT_COMPACTION_STALE_PARENT/u);
  const restored = restoreCompactionContext({ project: h.task.project, root: h.root, session_id: h.task.session_id, stateDir: h.stateDir });
  assert.notEqual(restored.status, "MISSING");
  assert.equal(restored.status, "UNVERIFIED", "fixture has no Git revision; restoration must retain the explicit freshness limitation");
  assert.equal(restored.needs_reconciliation, true);
  const context = buildSessionStartContext({
    project: h.task.project,
    root: h.root,
    source: "compact",
    taskState: restored.checkpoint,
    maxChars: 6_000,
  });
  assert.match(context.context, /pending after restart/u);
  assert.match(context.context, /blackbirddb-context-compaction-v1/u);
  const loaded = loadTaskContext({ project: h.task.project, root: h.root, session_id: h.task.session_id }, { stateDir: h.stateDir });
  assert.equal(loaded?.state.id, first.id);
});

test("rejects malformed coordination fences before invoking the fence callback", (t) => {
  const h = fixture("malformed-fence");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const candidate = buildCompactionCandidate({ task: h.task, events: [event(h, "pending", 1, "action_pending", { text: "do not publish" })] });
  assert.throws(() => publishCompactionCheckpoint(candidate, { stateDir: h.stateDir }), /CONTEXT_COMPACTION_FENCE_REQUIRED/u);
  let callbackCalls = 0;
  assert.throws(() => publishCompactionCheckpoint(candidate, {
    stateDir: h.stateDir,
    coordination_fence: { claim_id: "", fencing_token: "fence-1", valid: () => { callbackCalls += 1; return true; } },
  }), /CONTEXT_COMPACTION_FENCE_INVALID/u);
  assert.equal(callbackCalls, 0);
  assert.equal(loadTaskContext(h.task, { stateDir: h.stateDir }), null);
});

test("rejects a stale dependency without replacing the latest checkpoint", (t) => {
  const h = fixture("stale-dependency");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const firstCandidate = buildCompactionCandidate({ task: h.task, events: [event(h, "one", 1, "action_pending", { text: "first" })], dependency_fingerprint: "revision-a" });
  const first = publishCompactionCheckpoint(firstCandidate, {
    stateDir: h.stateDir,
    current_dependency_fingerprint: "revision-a",
    coordination_fence: { claim_id: "claim-1", fencing_token: "fence-1", valid: () => true },
  });
  const secondCandidate = buildCompactionCandidate({
    task: first,
    previous: first,
    events: [event(h, "two", 2, "action_pending", { text: "second" })],
    dependency_fingerprint: "revision-b",
  });
  assert.throws(() => publishCompactionCheckpoint(secondCandidate, { stateDir: h.stateDir, current_dependency_fingerprint: "revision-a", coordination_fence: { claim_id: "claim-1", fencing_token: "fence-1", valid: () => true } }), /CONTEXT_COMPACTION_STALE_DEPENDENCY/u);
  const latest = loadTaskContext(h.task, { stateDir: h.stateDir });
  assert.equal(latest?.state.id, first.id);
  assert.equal(latest?.state.compaction?.source_event_range.watermark, 1);
});

test("marks a sequence gap dirty and does not advance the watermark past the safe contiguous event", (t) => {
  const h = fixture("watermark-gap");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const candidate = buildCompactionCandidate({ task: h.task, events: [event(h, "event-1", 1, "action_pending", { text: "first" }), event(h, "event-3", 3, "action_pending", { text: "third" })] });
  assert.equal(candidate.dirty, true);
  assert.equal(candidate.metadata.source_event_range.watermark, 1);
  assert.ok(candidate.omitted_events.includes("event-3") || candidate.metadata.omitted.includes("event-3") || candidate.dirty);
  assert.equal(validateCompactionCandidate(candidate).valid, true, "dirty is a warning; caller can reconcile from the authoritative event stream");
});

test("keeps the previous watermark when a later incremental batch contains a gap", (t) => {
  const h = fixture("watermark-gap-after-checkpoint");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const first = buildCompactionCandidate({ task: h.task, events: [event(h, "event-1", 1, "action_pending", { text: "first" })] });
  const saved = saveTaskContext(first.task, { stateDir: h.stateDir });
  const candidate = buildCompactionCandidate({
    task: h.task,
    previous: saved,
    events: [event(h, "event-2", 2, "action_pending", { text: "second" }), event(h, "event-4", 4, "action_pending", { text: "fourth" })],
  });
  assert.equal(candidate.metadata.source_event_range.watermark, 2);
  assert.equal(candidate.dirty, true);
  assert.ok(candidate.omitted_events.includes("event-4") || candidate.dirty);
});

test("budget tiers measure serialized bytes and reject a candidate containing an unredacted secret", (t) => {
  const h = fixture("budget");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const noisy = Array.from({ length: 40 }, (_, index) => event(h, `noise-${index}`, index + 1, "action_pending", { text: "x".repeat(300) }));
  const events = noisy.map((item, index) => ({ ...item, kind: "action_pending" as const, id: `pending-${index}` }));
  const compact = buildCompactionCandidate({ task: h.task, events, budget_tier: "compact" });
  assert.ok(compact.payload_bytes <= CONTEXT_COMPACTION_BUDGET_BYTES.compact);
  assert.equal(typeof compact.payload_bytes, "number");
  const secret = { ...compact, task: { ...compact.task, objective: "api_key=sk-test-secret" } };
  const validation = validateCompactionCandidate(secret);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.includes("secret_detected"));
});

test("subagent merge requires project/root scope, keeps UNKNOWN outcomes out, and preserves old checkpoints without metadata", (t) => {
  const h = fixture("subagent");
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const merged = mergeSubagentResult(h.task, { child_session_id: "child-1", allowed_child_sessions: ["child-1"], project: h.task.project, root: h.root, status: "COMPLETED", summary: "verified the bounded renderer" });
  assert.ok(merged.completed_actions.some((row) => row.text.includes("verified the bounded renderer")));
  const unknown = mergeSubagentResult(merged, { child_session_id: "child-2", allowed_child_sessions: ["child-2"], project: h.task.project, root: h.root, status: "UNKNOWN", summary: "not verified" });
  assert.deepEqual(unknown, merged);
  assert.throws(() => mergeSubagentResult(h.task, { child_session_id: "child-3", project: "other-project", root: h.root, status: "COMPLETED", summary: "foreign" }), /CONTEXT_COMPACTION_SUBAGENT_SCOPE/u);
  const old = saveTaskContext(h.task, { stateDir: h.stateDir });
  const context = buildSessionStartContext({ project: h.task.project, root: h.root, source: "resume", taskState: { state: old, freshness: "CURRENT", stale_reasons: [] }, maxChars: 6_000 });
  assert.match(context.context, /Preserve the original task objective/u);
  assert.doesNotMatch(context.context, /blackbirddb-context-compaction-v1/u);
});

