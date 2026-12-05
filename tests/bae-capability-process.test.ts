import assert from "node:assert/strict";
import test from "node:test";
import { validateCapabilityProcessEvidence } from "../scripts/bae-v13-pilot.ts";

const event = (task_id: string) => ({ task_id, capability_id: "cap-1", tool_id: "bae.measure", tool_version: "1" });

test("capability Process A/B evidence requires distinct real process identities and shared storage", () => {
  const build = {
    process_id: 101,
    storage_identity: "C:/lab/bae.sqlite",
    project_identity: "project-a",
    capability_id: "cap-1",
    capability_version: "1",
    task_ids: ["task-a"],
    capability_tool_events: [event("task-a")],
    real_cloud_inference_by_task: { build: true },
  };
  const reuse = {
    process_id: 202,
    storage_identity: "C:/lab/bae.sqlite",
    project_identity: "project-a",
    capability_id: "cap-1",
    capability_version: "1",
    task_id: "task-b",
    execution_events: [event("task-b")],
    real_cloud_inference: true,
  };
  const valid = validateCapabilityProcessEvidence(build, reuse, "C:/lab/bae.sqlite", "project-a");
  assert.equal(valid.valid, true);
  assert.equal(valid.process_ids_distinct, true);
  assert.equal(valid.storage_identity_match, true);
  assert.equal(valid.task_bound_execution_events, true);
});

test("capability Process A/B evidence rejects same PID, identity drift, or missing task events", () => {
  const build = { process_id: 101, storage_identity: "db", project_identity: "project", capability_id: "cap", capability_version: "1", task_ids: ["task-a"], capability_tool_events: [event("task-a")], real_cloud_inference_by_task: { build: true } };
  const reuse = { process_id: 101, storage_identity: "other-db", project_identity: "project", capability_id: "cap", capability_version: "1", task_id: "task-b", execution_events: [], real_cloud_inference: true };
  const result = validateCapabilityProcessEvidence(build, reuse, "db", "project");
  assert.equal(result.valid, false);
  assert.equal(result.process_ids_distinct, false);
  assert.equal(result.storage_identity_match, false);
  assert.equal(result.task_bound_execution_events, false);
});
