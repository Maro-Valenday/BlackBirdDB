import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  addHypothesis,
  addObservation,
  addProbe,
  completeProbe,
  resolveInvestigation,
  startInvestigation,
  updateHypothesis,
} from "../src/core/causal-investigation.ts";
import {
  linkResolvedCausalInvestigationToExperienceBrain,
  recommendExperienceStrategy,
  recordExperienceBrainObservation,
} from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { migrate, openStore } from "../src/core/store.ts";

const REVISION = "causal-v11-fixture-revision";
const ACTOR = "causal-v11-executor";
const SOURCE = { source: "registered_mechanism", event: "CausalProbeObserved", trusted_interface: true, executor_id: ACTOR };

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-brain-causal-v11-${label}-`));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const project = `causal-v11-${label}`;
  const primary = openStore({ path: join(base, "policy.sqlite"), schemaCheck: "skip" });
  migrate(primary.db);
  const experience = openExperienceStore({ path: join(base, "experience.sqlite"), root });
  return { base, root, project, primary, experience };
}

function close(fx: ReturnType<typeof fixture>): void {
  fx.experience.close();
  fx.primary.close();
  rmSync(fx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
}

test("resolved causal probe links only to its exact trusted Brain trace", (t) => {
  const fx = fixture("exact");
  t.after(() => close(fx));
  const sessionId = "session-causal-exact";
  const taskId = "task-causal-exact";
  const stateDir = join(fx.base, "investigations");
  const identity = { project: fx.project, root: fx.root, session_id: sessionId };
  const options = { stateDir, now: new Date("2026-11-10T00:00:00.000Z") };
  const started = startInvestigation({ ...identity, objective: "Identify the import normalization regression", current_revision: REVISION }, options);
  const confirmed = addHypothesis({ ...identity, investigation_id: started.id, statement: "Normalization drops the import edge after parsing" }, options);
  const alternative = addHypothesis({ ...identity, investigation_id: started.id, statement: "The parser never emits the import edge" }, options);
  const first = addObservation({
    ...identity, investigation_id: started.id, kind: "code_observation", summary: "Parser output includes the import edge",
    source: "registered-parser-inspection", tool_use_id: "tool-parser-inspection", tool_name: "read parser output",
    revision: REVISION, evidence_refs: ["evidence:parser-output"],
  }, options);
  const second = addObservation({
    ...identity, investigation_id: started.id, kind: "test_result", summary: "The edge disappears after normalization",
    source: "registered-normalizer-test", tool_use_id: "tool-normalizer-test", tool_name: "run normalizer test",
    revision: REVISION, evidence_refs: ["evidence:normalizer-test"],
  }, options);
  updateHypothesis({
    ...identity, investigation_id: started.id, hypothesis_id: confirmed.hypothesis.id, status: "CONFIRMED",
    supporting_observation_ids: [first.observation.id, second.observation.id], evidence_refs: ["evidence:confirmed-cause"],
  }, options);
  updateHypothesis({
    ...identity, investigation_id: started.id, hypothesis_id: alternative.hypothesis.id, status: "REFUTED",
    contradicting_observation_ids: [first.observation.id], refuted_reason: "The parser output contains the edge",
  }, options);
  const probe = addProbe({
    ...identity, investigation_id: started.id, goal: "Compare parser output with normalized graph",
    hypothesis_ids: [confirmed.hypothesis.id, alternative.hypothesis.id],
    expected_outcomes: [
      { hypothesis_id: confirmed.hypothesis.id, outcome: "supports", description: "edge disappears in normalization" },
      { hypothesis_id: alternative.hypothesis.id, outcome: "contradicts", description: "parser output contains edge" },
    ],
  }, options);
  const completedProbe = completeProbe({
    ...identity, investigation_id: started.id, probe_id: probe.probe.id, status: "COMPLETED",
    result: "Independent parser and normalizer observations confirm the edge is dropped during normalization",
    observation_ids: [first.observation.id, second.observation.id], evidence_refs: ["evidence:probe-result"],
    hypothesis_outcomes: { [confirmed.hypothesis.id]: "supports", [alternative.hypothesis.id]: "contradicts" },
  }, options);
  const resolved = resolveInvestigation({
    ...identity, investigation_id: started.id, status: "RESOLVED", confirmed_hypothesis_id: confirmed.hypothesis.id,
    resolution: "Preserve the normalized import edge", evidence_refs: ["evidence:resolution"],
  }, options);
  assert.equal(resolved.state.status, "RESOLVED");
  assert.equal(completedProbe.probe.status, "COMPLETED");

  const recommendation = recommendExperienceStrategy({
    task: "Trace the causal import normalization regression",
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: taskId,
    investigation_id: started.id,
    session_id: sessionId,
    turn_id: "turn-causal-exact",
    agent_id: ACTOR,
    currentRevision: REVISION,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(recommendation.status, "OK");
  const traceObservation = recordExperienceBrainObservation({
    task: "Trace the causal import normalization regression",
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id,
    session_id: sessionId,
    turn_id: "turn-causal-exact",
    task_id: taskId,
    investigation_id: started.id,
    agent_id: ACTOR,
    currentRevision: REVISION,
    actions: [first.observation, second.observation].map((observation, index) => ({
      action_id: `causal-action-${index + 1}`,
      activity: "CAUSAL_PROBE_OBSERVATION",
      probe_id: probe.probe.id,
      observation_id: observation.id,
      tool_use_id: observation.tool_use_id,
      agent_id: ACTOR,
      provenance: SOURCE,
    })),
    provenance: { ...SOURCE, event: "PostToolUse" },
    causal_probe_refs: [probe.probe.id],
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
  assert.equal(traceObservation.status, "RECORDED", JSON.stringify(traceObservation));

  const linked = linkResolvedCausalInvestigationToExperienceBrain({
    state: resolved.state,
    policyDb: fx.primary.db,
    project: fx.project,
    root: fx.root,
    task_id: taskId,
    evidence_ref: "evidence:resolution",
    investigation_id: started.id,
    session_id: sessionId,
    current_revision: REVISION,
    now: new Date("2026-11-10T00:01:00.000Z"),
  });
  assert.equal(linked.status, "LINKED", JSON.stringify(linked));
  assert.equal(linked.recommendation_id, recommendation.recommendation_id);
  assert.equal(linked.trace_id, traceObservation.trace_id);
  assert.equal(linked.actual_strategy, "CAUSAL_PROBE");
  assert.equal(linked.attribution_method, "OBSERVED");
  assert.equal(linked.reward_created, false, "causal resolution provides attribution context but does not itself create a reward");

  const trace = fx.primary.db.prepare("SELECT causal_probe_refs_json,verification_refs_json,evidence_refs_json,status FROM experience_brain_decision_traces WHERE trace_id=?")
    .get(traceObservation.trace_id) as Record<string, unknown>;
  assert.deepEqual(JSON.parse(String(trace.causal_probe_refs_json)), [probe.probe.id]);
  assert.ok((JSON.parse(String(trace.verification_refs_json)) as string[]).includes(first.observation.id));
  assert.ok((JSON.parse(String(trace.verification_refs_json)) as string[]).includes(second.observation.id));
  assert.ok((JSON.parse(String(trace.evidence_refs_json)) as string[]).includes("evidence:resolution"));
  assert.equal(trace.status, "OPEN");

  const ambiguousRecommendation = recommendExperienceStrategy({
    task: "Trace the causal import normalization regression",
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: taskId,
    investigation_id: started.id,
    session_id: sessionId,
    turn_id: "turn-causal-duplicate-recommendation",
    agent_id: ACTOR,
    currentRevision: REVISION,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(ambiguousRecommendation.status, "OK");
  const ambiguous = linkResolvedCausalInvestigationToExperienceBrain({
    state: resolved.state,
    policyDb: fx.primary.db,
    project: fx.project,
    root: fx.root,
    task_id: taskId,
    evidence_ref: "evidence:resolution",
    investigation_id: started.id,
    session_id: sessionId,
    current_revision: REVISION,
  });
  assert.equal(ambiguous.status, "NOT_LINKED");
  assert.match(String(ambiguous.reason), /ambiguous/u);
});
