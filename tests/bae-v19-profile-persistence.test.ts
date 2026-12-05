import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openBaeStore } from "../src/core/autonomous-engineer.ts";
import { createEngineeringEfficiencyProfile } from "../src/core/engineering-efficiency.ts";
import { listPersistedEngineeringEfficiencyProfiles, persistEngineeringEfficiencyProfile } from "../src/core/bae-v19-profile-persistence.ts";

function makeProfile() {
  return createEngineeringEfficiencyProfile({
    task_id: "task-profile-1",
    category: "diagnosis",
    provider: "codex",
    model: "gpt-test",
    thread_ids: ["thread-1"],
    call_ids: ["call-1"],
    observations: [{ actions: 1, inference_calls: 1, latency_ms: 4, success: true }],
    verification: { status: "PASS", details: ["independent"] },
  });
}

test("profile round-trips through the existing BAE event ledger", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v19-profile-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root });
  try {
    const profile = makeProfile();
    persistEngineeringEfficiencyProfile(store, "project-v19", profile);
    const rows = listPersistedEngineeringEfficiencyProfiles(store, "project-v19", profile.task_id);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], profile);
  } finally { store.close(); }
});

test("malformed and truncated event payloads are ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v19-profile-invalid-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root });
  try {
    store.log("project-v19", "ENGINEERING_EFFICIENCY_PROFILE", "bad-1", { schema_version: 1, profile: { task_id: "bad" } });
    store.db.prepare("INSERT INTO bae_events(event_id,project,task_id,event_type,payload_json,created_at) VALUES(?,?,?,?,?,?)").run("bad-json", "project-v19", "bad-2", "ENGINEERING_EFFICIENCY_PROFILE", "{broken", new Date().toISOString());
    assert.deepEqual(listPersistedEngineeringEfficiencyProfiles(store, "project-v19"), []);
  } finally { store.close(); }
});

test("arbitrary state is sanitized without redacting numeric token metrics", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v19-profile-redaction-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root });
  try {
    const profile = makeProfile();
    profile.initial_state = { api_key: "secret-value", nested: { password: "p@ss", note: "Bearer abc123" } };
    profile.final_result = { credentials: "should-not-survive", ok: true };
    persistEngineeringEfficiencyProfile(store, "project-v19", profile);
    const row = listPersistedEngineeringEfficiencyProfiles(store, "project-v19", profile.task_id)[0];
    assert.ok(row);
    assert.deepEqual(row.initial_state, { api_key: "[REDACTED]", nested: { password: "[REDACTED]", note: "Bearer [REDACTED]" } });
    assert.deepEqual(row.final_result, { credentials: "[REDACTED]", ok: true });
    assert.equal(row.efficiency.inference_calls.value, 1);
  } finally { store.close(); }
});

test("free-form profile strings are sanitized", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v19-profile-string-redaction-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root });
  try {
    const profile = makeProfile();
    profile.provider = "provider-api_key=provider-secret";
    profile.model = "model authorization: Bearer model-secret";
    profile.thread_ids = ["thread-token=thread-secret"];
    profile.call_ids = ["call-password=call-secret"];
    profile.verification.details = ["verification secret=verification-secret"];
    profile.efficiency.estimated_input_tokens.source = "source token=source-secret";
    persistEngineeringEfficiencyProfile(store, "project-v19", profile);
    const row = listPersistedEngineeringEfficiencyProfiles(store, "project-v19", profile.task_id)[0];
    assert.ok(row);
    const text = JSON.stringify(row);
    assert.doesNotMatch(text, /provider-secret|model-secret|thread-secret|call-secret|verification-secret|source-secret/u);
    assert.equal(row.efficiency.inference_calls.value, 1);
    assert.equal(row.efficiency.estimated_input_tokens.provenance, "NOT_MEASURED");
  } finally { store.close(); }
});

test("oversized profiles fail closed before event persistence", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v19-profile-size-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root });
  try {
    const profile = makeProfile();
    profile.initial_state = { evidence: "x".repeat(5_000) };
    assert.throws(() => persistEngineeringEfficiencyProfile(store, "project-v19", profile), /BAE_V19_PROFILE_PAYLOAD_TOO_LARGE/u);
    assert.deepEqual(listPersistedEngineeringEfficiencyProfiles(store, "project-v19", profile.task_id), []);
  } finally { store.close(); }
});

