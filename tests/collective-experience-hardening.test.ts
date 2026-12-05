import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  collectiveExperienceContext,
  collectiveExperienceLearningSignals,
  bridgeCollectiveExperienceLearning,
  collectiveVerifiedSkills,
  fuseCollectiveEvidence,
  ingestCollectiveCoordinationEvent,
  inspectCollectiveExperience,
  retractCollectiveExperience,
} from "../src/core/collective-experience.ts";
import { appendEvidence, ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { ensureProceduralSkillStorage, searchProceduralSkills } from "../src/core/procedural-skills.ts";
import { invalidateCollectiveExperienceOutcomes, recordExperienceBrainObservation, recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { deriveWorkspaceIdentity, publishCoordinationEvent, registerPresence, type WorkspaceIdentity } from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-collective-hardening-${label}-`));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const store = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(store.db);
  ensureEvidenceSchema(store.db);
  const experience = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  const identity = deriveWorkspaceIdentity(root, `hardening-${label}`);
  return { base, root, store, experience, identity, close: () => { experience.close(); store.close(); rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); } };
}

function presence(fx: ReturnType<typeof fixture>, identity: WorkspaceIdentity, session: string): void {
  registerPresence(fx.store.db, identity, { session_id: session, status: "ACTIVE", ttl_ms: 60 * 60 * 1000, visibility: "PROJECT_SHARED" });
}

function evidence(fx: ReturnType<typeof fixture>, task: string, dedupe: string, correlation = dedupe, sourceRevision = "rev-a", result: Record<string, unknown> = { passed: true }): string {
  return String(appendEvidence(fx.store.db, {
    project: fx.identity.project_id, task_id: task, revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT",
    source: "collective-hardening", source_revision: sourceRevision, checks: ["target"], result,
    origin: "REGISTERED_MECHANISM", dedupe_key: dedupe, correlation_id: correlation,
  }).evidence_id);
}

function event(fx: ReturnType<typeof fixture>, identity: WorkspaceIdentity, session: string, dedupe: string, payload: Record<string, unknown>, refs: string[]) {
  return publishCoordinationEvent(fx.store.db, identity, {
    session_id: session, event_type: "TEST_RESULT", dedup_key: dedupe, task_ids: [String(payload.task_id)],
    visibility: "PROJECT_SHARED", confidence: "CONFIRMED", evidence_refs: refs, payload, provenance: "hardening-test", source: "hardening-test",
  });
}

function ingest(fx: ReturnType<typeof fixture>, identity: WorkspaceIdentity, id: string) {
  return ingestCollectiveCoordinationEvent(fx.store.db, { identity, source_event_id: id, now: new Date("2026-11-12T00:00:00.000Z") });
}

test("revoking a fused source revokes its aggregate and removes activation", () => {
  const fx = fixture("revoke-fused");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const a = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "revoke-a", { task_id: "task-r", revision: "rev-r", strategy: "TEST_FIRST" }, [evidence(fx, "task-r", "r-a", "r-a", "rev-r")]).event_id));
    const b = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "revoke-b", { task_id: "task-r", revision: "rev-r", strategy: "TEST_FIRST", outcome: "SUCCESS", attribution_method: "OBSERVED", attribution_confidence: "HIGH" }, [evidence(fx, "task-r", "r-b", "r-b", "rev-r")]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const revoked = retractCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: String(a.collective_id), reason: "later disproved" });
    assert.equal(revoked.status, "REVOKED");
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-r" }).status, "NO_MATCH");
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
    assert.equal(inspectCollectiveExperience(fx.store.db, { identity: fx.identity, status: "REVOKED" }).length, 2);
  } finally { fx.close(); }
});

test("explicit fusion across revisions never becomes a fused learning signal", () => {
  const fx = fixture("revision");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const a = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "revision-a", { task_id: "task-v", revision: "rev-1", strategy: "CODE_TRACE" }, [evidence(fx, "task-v", "v-a", "v-a", "rev-1")]).event_id));
    const b = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "revision-b", { task_id: "task-v", revision: "rev-2", strategy: "CODE_TRACE", outcome: "SUCCESS" }, [evidence(fx, "task-v", "v-b", "v-b", "rev-2")]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.notEqual(fused.status, "FUSED");
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("two evidence rows with the same origin are not independent confirmation", () => {
  const fx = fixture("same-origin");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const sharedOrigin = "copied-message";
    const a = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "origin-a", { task_id: "task-o", revision: "rev-o", strategy: "TEST_FIRST" }, [evidence(fx, "task-o", "o-a", sharedOrigin, "rev-o")]).event_id));
    const b = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "origin-b", { task_id: "task-o", revision: "rev-o", strategy: "TEST_FIRST", outcome: "SUCCESS" }, [evidence(fx, "task-o", "o-b", sharedOrigin, "rev-o")]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.notEqual(fused.status, "FUSED");
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("an outcome without its own evidence cannot borrow another session's reward", () => {
  const fx = fixture("missing-source-evidence");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const firstEvidence = evidence(fx, "task-borrow", "borrow-a", "borrow-a", "rev-borrow");
    const secondEvidence = evidence(fx, "task-borrow", "borrow-b", "borrow-b", "rev-borrow");
    const first = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "borrow-a", { task_id: "task-borrow", revision: "rev-borrow", strategy: "TEST_FIRST" }, [firstEvidence]).event_id));
    const second = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "borrow-b", { task_id: "task-borrow", revision: "rev-borrow", strategy: "TEST_FIRST", outcome: "SUCCESS" }, [secondEvidence]).event_id));
    fx.store.db.prepare("UPDATE experience_brain_collective_events SET evidence_refs_json='[]' WHERE collective_id=?").run(String(second.collective_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(first.collective_id), String(second.collective_id)] });
    assert.notEqual(fused.status, "FUSED", JSON.stringify(fused));
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("evidence without matching revision or task identity is not applicable", () => {
  const fx = fixture("missing-applicability");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const unbound = String(appendEvidence(fx.store.db, {
      project: fx.identity.project_id, task_id: undefined, revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT",
      source: "collective-hardening", checks: ["target"], result: { passed: true }, origin: "REGISTERED_MECHANISM",
      dedupe_key: "missing-applicability",
    }).evidence_id);
    const a = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "missing-a", { task_id: "task-m", revision: "rev-m", strategy: "TEST_FIRST" }, [unbound]).event_id));
    const bEvidence = evidence(fx, "task-m", "m-b", "m-b", "rev-m");
    const b = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "missing-b", { task_id: "task-m", revision: "rev-m", strategy: "TEST_FIRST", outcome: "SUCCESS" }, [bEvidence]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.notEqual(fused.status, "FUSED", JSON.stringify(fused));
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("a discovery that names a strategy does not receive execution credit", () => {
  const fx = fixture("discovery-attribution");
  try {
    presence(fx, fx.identity, "agent-a");
    presence(fx, fx.identity, "agent-b");
    const aEvidence = evidence(fx, "task-d", "d-a", "d-a", "rev-d");
    const bEvidence = evidence(fx, "task-d", "d-b", "d-b", "rev-d");
    const a = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "discovery-a", { category: "DISCOVERY", task_id: "task-d", revision: "rev-d", strategy: "TEST_FIRST" }, [aEvidence]).event_id));
    const b = ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-b", "verification-b", { category: "VERIFICATION", task_id: "task-d", revision: "rev-d", strategy: "TEST_FIRST", outcome: "SUCCESS" }, [bEvidence]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const aggregate = inspectCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: String(fused.collective_id) });
    assert.equal(aggregate[0]?.attribution_method, "UNKNOWN");
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("WORKSPACE context includes compatible project provenance and excludes incompatible branch", () => {
  const fx = fixture("workspace");
  try {
    const linked: WorkspaceIdentity = { ...fx.identity, root_key: "linked-root", branch: "main", revision: "rev-w" };
    const incompatible: WorkspaceIdentity = { ...fx.identity, root_key: "other-root", branch: "feature", revision: "rev-w" };
    presence(fx, fx.identity, "agent-a");
    presence(fx, linked, "agent-b");
    presence(fx, incompatible, "agent-c");
    ingest(fx, fx.identity, String(event(fx, fx.identity, "agent-a", "workspace-a", { task_id: "task-w", revision: "rev-w", strategy: "CODE_TRACE" }, [evidence(fx, "task-w", "w-a", "w-a", "rev-w")]).event_id));
    ingest(fx, linked, String(event(fx, linked, "agent-b", "workspace-b", { task_id: "task-w", revision: "rev-w", strategy: "CODE_TRACE" }, [evidence(fx, "task-w", "w-b", "w-b", "rev-w")]).event_id));
    ingest(fx, incompatible, String(event(fx, incompatible, "agent-c", "workspace-c", { task_id: "task-w", revision: "rev-w", strategy: "CODE_TRACE" }, [evidence(fx, "task-w", "w-c", "w-c", "rev-w")]).event_id));
    const context = collectiveExperienceContext(fx.store.db, { identity: { ...fx.identity, project: "hardening-workspace", branch: "main", revision: "rev-w" }, scope: "WORKSPACE", task_id: "task-w", revision: "rev-w" });
    assert.equal(context.status, "OK");
    const records = context.records as Array<Record<string, unknown>>;
    assert.equal(records.length, 2);
    assert.ok(records.every((row) => row.revision === "rev-w"));
  } finally { fx.close(); }
});

test("GLOBAL context exposes only independently fused project evidence", () => {
  const fx = fixture("global-scope");
  try {
    const otherRoot = join(fx.base, "project-b");
    mkdirSync(otherRoot, { recursive: true });
    const other: WorkspaceIdentity = { ...deriveWorkspaceIdentity(otherRoot, "project-b"), revision: "rev-global" };
    presence(fx, fx.identity, "global-a");
    presence(fx, fx.identity, "global-a-verifier");
    presence(fx, other, "global-b");
    presence(fx, other, "global-b-verifier");
    const publishProjectPair = (identity: WorkspaceIdentity, prefix: string, evidenceProject: string) => {
      const firstEvidence = String(appendEvidence(fx.store.db, {
        project: evidenceProject, task_id: "task-global", revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT",
        source: "global-test", source_revision: "rev-global", checks: ["target"], result: { passed: true }, origin: "REGISTERED_MECHANISM",
        dedupe_key: `${prefix}-a`, correlation_id: `${prefix}-a`,
      }).evidence_id);
      const secondEvidence = String(appendEvidence(fx.store.db, {
        project: evidenceProject, task_id: "task-global", revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT",
        source: "global-test", source_revision: "rev-global", checks: ["target"], result: { passed: true }, origin: "REGISTERED_MECHANISM",
        dedupe_key: `${prefix}-b`, correlation_id: `${prefix}-b`,
      }).evidence_id);
      const firstSession = prefix === "project-a" ? "global-a" : "global-b";
      const verifierSession = prefix === "project-a" ? "global-a-verifier" : "global-b-verifier";
      const first = ingest(fx, identity, String(event(fx, identity, firstSession, `${prefix}-event-a`, {
        category: "EXECUTION", task_id: "task-global", revision: "rev-global", strategy: "TEST_FIRST",
      }, [firstEvidence]).event_id));
      const verifier = ingest(fx, identity, String(event(fx, identity, verifierSession, `${prefix}-event-b`, {
        category: "VERIFICATION", task_id: "task-global", revision: "rev-global", strategy: "TEST_FIRST", outcome: "SUCCESS",
      }, [secondEvidence]).event_id));
      const fused = fuseCollectiveEvidence(fx.store.db, { identity, collective_ids: [String(first.collective_id), String(verifier.collective_id)] });
      assert.equal(fused.status, "FUSED", JSON.stringify({ prefix, fused }));
    };
    publishProjectPair(fx.identity, "project-a", fx.identity.project_id);
    publishProjectPair(other, "project-b", other.project_id);
    const global = collectiveExperienceContext(fx.store.db, { identity: fx.identity, scope: "GLOBAL", revision: "rev-global", task_id: "task-global" });
    assert.equal(global.status, "OK", JSON.stringify(global));
    const records = global.records as Array<Record<string, unknown>>;
    assert.equal(new Set(records.map((record) => String(record.source_session_id ?? ""))).size >= 2, true, JSON.stringify(global));
    assert.ok(records.every((record) => record.evidence_status === "VERIFIED"));
    assert.deepEqual(collectiveExperienceContext(fx.store.db, { identity: fx.identity, scope: "GLOBAL", revision: "rev-other", task_id: "task-global" }).records, []);
  } finally { fx.close(); }
});

test("collective Brain bridge is idempotent under racing SQLite handles", async () => {
  const fx = fixture("bridge-idempotent");
  const secondDb = new DatabaseSync(join(fx.base, "blackbird.db"));
  try {
    presence(fx, fx.identity, "executor");
    presence(fx, fx.identity, "verifier");
    const task = "Use the verified strategy for the bridge test.";
    const recommendation = recommendExperienceStrategy({
      task, project: fx.identity.project_id, root: fx.root, scope: "PROJECT", task_id: "task-bridge", investigation_id: "investigation-bridge",
      session_id: "executor", turn_id: "turn-bridge", currentRevision: "rev-b", db: fx.store.db, policyDb: fx.store.db,
    }, fx.experience);
    const observed = recordExperienceBrainObservation({
      task, project: fx.identity.project_id, root: fx.root, scope: "PROJECT", task_id: "task-bridge", investigation_id: "investigation-bridge",
      session_id: "executor", turn_id: "turn-bridge", currentRevision: "rev-b", recommendation_id: recommendation.recommendation_id,
      actions: [{ kind: "STRUCTURED_EXECUTION", strategy: "TEST_FIRST", tool_use_id: "bridge-action", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } }],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
      db: fx.store.db, policyDb: fx.store.db,
    });
    const traceId = String(observed.trace_id);
    const recommendationId = String(recommendation.recommendation_id);
    const bridgeEvidence = { status: "PASS", tool_use_id: "bridge-action" };
    const evidenceA = evidence(fx, "task-bridge", "bridge-a", "bridge-a", "rev-b", bridgeEvidence);
    const evidenceB = evidence(fx, "task-bridge", "bridge-b", "bridge-b", "rev-b", bridgeEvidence);
    const sourceA = ingest(fx, fx.identity, String(event(fx, fx.identity, "executor", "bridge-source-a", {
      category: "EXECUTION", task_id: "task-bridge", revision: "rev-b", strategy: "TEST_FIRST", recommendation_id: recommendationId, trace_id: traceId,
    }, [evidenceA]).event_id));
    const sourceB = ingest(fx, fx.identity, String(event(fx, fx.identity, "verifier", "bridge-source-b", {
      category: "VERIFICATION", task_id: "task-bridge", revision: "rev-b", strategy: "TEST_FIRST", outcome: "SUCCESS", recommendation_id: recommendationId, trace_id: traceId,
    }, [evidenceB]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(sourceA.collective_id), String(sourceB.collective_id)] });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const runBridge = (db: DatabaseSync) => new Promise<Record<string, unknown>>((resolve) => {
      setImmediate(() => resolve(bridgeCollectiveExperienceLearning(db, { identity: fx.identity, task, revision: "rev-b", policyDb: db, experienceStore: fx.experience })));
    });
    const [first, second] = await Promise.all([runBridge(fx.store.db), runBridge(secondDb)]);
    const countAfterRace = Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=?").get(fx.identity.project_id) as { n: number }).n);
    assert.equal(countAfterRace, 1, JSON.stringify({ first, second }));
    assert.deepEqual([first.status, second.status].sort(), ["LINKED", "NOT_LINKED"], JSON.stringify({ first, second }));
    const linked = first.status === "LINKED" ? first : second;
    const duplicate = first.status === "NOT_LINKED" ? first : second;
    assert.equal((linked.outcome as Record<string, unknown> | undefined)?.accepted, true, JSON.stringify({ first, second }));
    assert.equal((duplicate.outcome as Record<string, unknown> | undefined)?.status, "DUPLICATE", JSON.stringify({ first, second }));

    const revoked = retractCollectiveExperience(fx.store.db, {
      identity: fx.identity,
      collective_id: String((first as Record<string, unknown>).signal_id),
      reason: "independent verification was later withdrawn",
    });
    assert.equal(revoked.status, "REVOKED", JSON.stringify(revoked));
    const linkedOutcome = fx.store.db.prepare(
      "SELECT accepted,applied,reason FROM experience_brain_outcomes WHERE source_ref=? ORDER BY occurred_at DESC LIMIT 1",
    ).get(String((first as Record<string, unknown>).signal_id)) as Record<string, unknown> | undefined;
    assert.equal(linkedOutcome?.accepted, 0, JSON.stringify({ revoked, linkedOutcome }));
    assert.equal(linkedOutcome?.applied, 0, JSON.stringify({ revoked, linkedOutcome }));
    assert.match(String(linkedOutcome?.reason ?? ""), /collective evidence revoked/u);
    assert.equal(Number(linkedOutcome?.accepted), 0);
    assert.ok(Array.isArray((revoked.invalidation as Record<string, unknown> | undefined)?.outcome_ids));
  } finally { secondDb.close(); fx.close(); }
});

test("retraction compensates an applied collective batch without a policy history link", () => {
  const fx = fixture("retract-missing-history");
  try {
    const db = fx.store.db;
    const strategies = ["INVESTIGATE_FIRST", "SKILL_FIRST", "TEST_FIRST", "CODE_TRACE", "DEPENDENCY_ANALYSIS", "CONFIGURATION_ANALYSIS", "ERROR_REPRODUCTION", "CAUSAL_PROBE", "RECOVERY", "ALTERNATIVE_APPROACH", "ASK_FOR_MISSING_INFORMATION"];
    const weights = Object.fromEntries(strategies.map((strategy) => [strategy, { bias: strategy === "TEST_FIRST" ? 0.8 : 0 }]));
    const stats = Object.fromEntries(strategies.map((strategy) => [strategy, { observations: strategy === "TEST_FIRST" ? 3 : 0, pass: strategy === "TEST_FIRST" ? 3 : 0, fail: 0, last_outcome_at: "2026-11-12T00:00:00.000Z" }]));
    db.prepare("INSERT INTO experience_brain_policies(scope,project,root_key,algorithm_version,policy_version,weights_json,stats_json,checksum,updated_at,active) VALUES(?,?,?,?,?,?,?,?,?,1)").run(
      "PROJECT", fx.identity.project_id, fx.identity.root_key, "v2-contextual-batched-linear", 1, JSON.stringify(weights), JSON.stringify(stats), "synthetic", "2026-11-12T00:00:00.000Z",
    );
    const insert = db.prepare(`INSERT INTO experience_brain_outcomes(
      outcome_id,dedupe_key,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,accepted,applied,source_ref,feature_json,delta_json,reason,occurred_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const refs = ["cex_missing-history-a", "cex_missing-history-b", "cex_missing-history-c"];
    refs.forEach((sourceRef, index) => insert.run(
      `brain_outcome_missing_history_${index}`, `dedupe_missing_history_${index}`, "PROJECT", fx.identity.project_id, fx.identity.root_key,
      fx.identity.project_id, fx.identity.root_key, "TEST_FIRST", "SUCCESS", 1, 1, sourceRef,
      JSON.stringify({ dimensions: { bias: 1 } }), JSON.stringify({ bias: 0.2 }), "synthetic applied collective outcome", `2026-11-12T00:00:0${index}.000Z`,
    ));
    const invalidation = invalidateCollectiveExperienceOutcomes(db, refs, "first collective batch was disproved");
    assert.equal(invalidation.compensated, true, JSON.stringify(invalidation));
    const policy = db.prepare("SELECT weights_json,stats_json FROM experience_brain_policies WHERE scope='PROJECT' AND project=? AND root_key=?").get(fx.identity.project_id, fx.identity.root_key) as { weights_json: string; stats_json: string };
    const restoredWeights = JSON.parse(policy.weights_json) as Record<string, Record<string, number>>;
    const restoredStats = JSON.parse(policy.stats_json) as Record<string, { observations: number; pass: number }>;
    assert.equal(restoredWeights.TEST_FIRST.bias, 0.2, "neutral TEST_FIRST baseline must be restored");
    assert.equal(restoredStats.TEST_FIRST.observations, 0);
    assert.equal(restoredStats.TEST_FIRST.pass, 0);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM experience_brain_policy_history WHERE reason LIKE '%without linked policy history%'").get() as { n: number }).n), 1);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE accepted=0 AND applied=0 AND source_ref LIKE 'cex_missing-history-%'").get() as { n: number }).n), 3);
  } finally { fx.close(); }
});

test("collective bridge advances across three fused signals and applies one Brain batch", () => {
  const fx = fixture("bridge-progression");
  try {
    const task = "Use the verified strategy for collective batch progression.";
    const revision = "rev-progression";
    const fusedIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const executor = `progress-executor-${index}`;
      const verifier = `progress-verifier-${index}`;
      presence(fx, fx.identity, executor);
      presence(fx, fx.identity, verifier);
      const taskId = `task-progression-${index}`;
      const recommendation = recommendExperienceStrategy({
        task, project: fx.identity.project_id, root: fx.root, scope: "PROJECT", task_id: taskId, investigation_id: `investigation-progression-${index}`,
        session_id: executor, turn_id: `turn-progression-${index}`, currentRevision: revision, db: fx.store.db, policyDb: fx.store.db,
      }, fx.experience);
      const actionId = `progress-action-${index}`;
      const observed = recordExperienceBrainObservation({
        task, project: fx.identity.project_id, root: fx.root, scope: "PROJECT", task_id: taskId, investigation_id: `investigation-progression-${index}`,
        session_id: executor, turn_id: `turn-progression-${index}`, currentRevision: revision, recommendation_id: String(recommendation.recommendation_id),
        actions: [{ kind: "STRUCTURED_EXECUTION", strategy: "TEST_FIRST", tool_use_id: actionId, provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } }],
        provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.store.db, policyDb: fx.store.db,
      });
      const refs = [
        evidence(fx, taskId, `progress-evidence-a-${index}`, `progress-origin-a-${index}`, revision, { status: "PASS", tool_use_id: actionId }),
        evidence(fx, taskId, `progress-evidence-b-${index}`, `progress-origin-b-${index}`, revision, { status: "PASS", tool_use_id: actionId }),
      ];
      const first = ingest(fx, fx.identity, String(event(fx, fx.identity, executor, `progress-source-a-${index}`, {
        category: "EXECUTION", task_id: taskId, revision, strategy: "TEST_FIRST", recommendation_id: String(recommendation.recommendation_id), trace_id: String(observed.trace_id),
      }, [refs[0]]).event_id));
      const second = ingest(fx, fx.identity, String(event(fx, fx.identity, verifier, `progress-source-b-${index}`, {
        category: "VERIFICATION", task_id: taskId, revision, strategy: "TEST_FIRST", outcome: "SUCCESS", recommendation_id: String(recommendation.recommendation_id), trace_id: String(observed.trace_id),
        attribution_method: "OBSERVED", attribution_confidence: "HIGH",
      }, [refs[1]]).event_id));
      const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(first.collective_id), String(second.collective_id)] });
      assert.equal(fused.status, "FUSED", JSON.stringify(fused));
      fusedIds.push(String(fused.collective_id));
    }
    const bridges = fusedIds.map(() => bridgeCollectiveExperienceLearning(fx.store.db, {
      identity: fx.identity, task, revision, policyDb: fx.store.db, experienceStore: fx.experience,
    }));
    assert.deepEqual(bridges.map((result) => result.status), ["LINKED", "LINKED", "LINKED"], JSON.stringify(bridges));
    assert.equal(new Set(bridges.map((result) => String(result.signal_id))).size, 3, JSON.stringify(bridges));
    const outcomes = Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE source_ref LIKE 'cex_fused_%'").get() as { n: number }).n);
    const applied = Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE source_ref LIKE 'cex_fused_%' AND applied=1").get() as { n: number }).n);
    const history = Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_policy_history WHERE training_refs_json LIKE '%brain_outcome_%'").get() as { n: number }).n);
    assert.equal(outcomes, 3);
    assert.equal(applied, 3);
    assert.equal(history, 1, "the three signals must be one bounded policy batch");
    const duplicate = bridgeCollectiveExperienceLearning(fx.store.db, { identity: fx.identity, task, revision, policyDb: fx.store.db, experienceStore: fx.experience });
    assert.equal(duplicate.status, "NOT_LINKED", JSON.stringify(duplicate));
    assert.equal((duplicate.outcome as Record<string, unknown> | undefined)?.status, "DUPLICATE", JSON.stringify(duplicate));
    assert.equal(Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_policy_history WHERE training_refs_json LIKE '%brain_outcome_%'").get() as { n: number }).n), 1);
  } finally { fx.close(); }
});

test("GLOBAL collective context requires independent evidence from multiple projects", () => {
  const fx = fixture("global-scope");
  try {
    const projects = ["global-a", "global-b"].map((name, index) => {
      const root = join(fx.base, name);
      mkdirSync(root, { recursive: true });
      const identity = deriveWorkspaceIdentity(root, `global-workspace-${index}`);
      presence(fx, identity, `global-agent-${index}`);
      const ref = String(appendEvidence(fx.store.db, {
        project: identity.project_id, task_id: "global-task", revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT",
        source: "global-scope-test", source_revision: "global-rev", checks: ["target"], result: { passed: true },
        origin: "REGISTERED_MECHANISM", dedupe_key: `global-evidence-${index}`,
      }).evidence_id);
      const published = publishCoordinationEvent(fx.store.db, identity, {
        session_id: `global-agent-${index}`, event_type: "TEST_RESULT", dedup_key: `global-event-${index}`,
        task_ids: ["global-task"], visibility: "PROJECT_SHARED", confidence: "CONFIRMED", evidence_refs: [ref],
        payload: { task_id: "global-task", revision: "global-rev", strategy: "TEST_FIRST", outcome: "SUCCESS", attribution_method: "OBSERVED", attribution_confidence: "HIGH" },
        provenance: "global-test", source: "test",
      });
      const ingested = ingestCollectiveCoordinationEvent(fx.store.db, { identity, source_event_id: String(published.event_id) });
      assert.equal(ingested.status, "RECORDED");
      return { identity, id: String(ingested.collective_id) };
    });
    assert.deepEqual(collectiveExperienceContext(fx.store.db, { identity: projects[0]!.identity, scope: "GLOBAL", revision: "global-rev" }).records, []);
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: projects[0]!.identity, collective_ids: projects.map((item) => item.id) });
    assert.notEqual(fused.status, "FUSED", "fusion across different project roots must remain blocked");
  } finally { fx.close(); }
});

test("collective attribution keeps recommendation, executor, verifier, and actual strategies distinct", () => {
  const fx = fixture("role-strategies");
  try {
    presence(fx, fx.identity, "executor");
    presence(fx, fx.identity, "verifier");
    const task = "Trace the parser edge and verify the focused regression.";
    const recommendation = recommendExperienceStrategy({
      task,
      project: fx.identity.project_id,
      root: fx.root,
      scope: "PROJECT",
      task_id: "task-roles",
      investigation_id: "investigation-roles",
      session_id: "executor",
      turn_id: "turn-roles",
      currentRevision: "rev-roles",
      db: fx.store.db,
      policyDb: fx.store.db,
    }, fx.experience);
    const observed = recordExperienceBrainObservation({
      task,
      project: fx.identity.project_id,
      root: fx.root,
      scope: "PROJECT",
      task_id: "task-roles",
      investigation_id: "investigation-roles",
      session_id: "executor",
      turn_id: "turn-roles",
      currentRevision: "rev-roles",
      recommendation_id: recommendation.recommendation_id,
      actions: [{ kind: "STRUCTURED_EXECUTION", strategy: "CODE_TRACE", tool_use_id: "role-action", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } }],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
      db: fx.store.db,
      policyDb: fx.store.db,
    });
    const recommendationId = String(recommendation.recommendation_id);
    const traceId = String(observed.trace_id);
    const evidenceA = evidence(fx, "task-roles", "roles-a", "roles-a", "rev-roles", { status: "PASS", tool_use_id: "role-action" });
    const evidenceB = evidence(fx, "task-roles", "roles-b", "roles-b", "rev-roles", { status: "PASS", tool_use_id: "role-action" });
    const sourceA = ingest(fx, fx.identity, String(event(fx, fx.identity, "executor", "roles-executor", {
      category: "EXECUTION", task_id: "task-roles", revision: "rev-roles", strategy: "CODE_TRACE", actual_strategy: "CODE_TRACE",
      recommended_strategy: "TEST_FIRST", initial_strategy: "CODE_TRACE", recommendation_id: recommendationId, trace_id: traceId,
      components: ["parser"], problem_category: "dependency", related_errors: ["missing-edge"], available_tools: ["read", "test"],
      action_sequence: [{ session_id: "executor", role: "EXECUTOR", strategy: "CODE_TRACE", action: "trace parser", outcome: "SUCCESS" }],
    }, [evidenceA]).event_id));
    const sourceB = ingest(fx, fx.identity, String(event(fx, fx.identity, "verifier", "roles-verifier", {
      category: "VERIFICATION", task_id: "task-roles", revision: "rev-roles", strategy: "CODE_TRACE", verifier_strategy: "DEPENDENCY_ANALYSIS",
      outcome: "SUCCESS", recommended_strategy: "TEST_FIRST", recommendation_id: recommendationId, trace_id: traceId,
      components: ["parser"], problem_category: "dependency", related_errors: ["missing-edge"], available_tools: ["read", "test"],
      action_sequence: [{ session_id: "verifier", role: "VERIFIER", strategy: "DEPENDENCY_ANALYSIS", action: "run regression", outcome: "SUCCESS" }],
    }, [evidenceB]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(sourceA.collective_id), String(sourceB.collective_id)] });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const signals = collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity, revision: "rev-roles" });
    assert.equal(signals.length, 1, JSON.stringify(signals));
    const signal = signals[0] as Record<string, unknown>;
    assert.equal(signal.recommendation_strategy, "TEST_FIRST");
    assert.equal(signal.actual_strategy, "CODE_TRACE");
    assert.notEqual(signal.recommendation_strategy, signal.actual_strategy);
    assert.deepEqual(signal.components, ["parser"]);
    assert.equal(signal.problem_category, "dependency");
    assert.deepEqual(signal.related_errors, ["missing-edge"]);
    const sequence = signal.action_sequence as Array<Record<string, unknown>>;
    assert.ok(sequence.some((action) => action.session_id === "executor" && action.strategy === "CODE_TRACE"));
    assert.ok(sequence.some((action) => action.session_id === "verifier" && action.strategy === "DEPENDENCY_ANALYSIS"));
    const bridge = bridgeCollectiveExperienceLearning(fx.store.db, {
      identity: fx.identity,
      task,
      revision: "rev-roles",
      policyDb: fx.store.db,
      experienceStore: fx.experience,
    });
    assert.equal(bridge.status, "LINKED", JSON.stringify(bridge));
    const trace = fx.store.db.prepare("SELECT actual_strategy,attribution_method,session_id FROM experience_brain_decision_traces WHERE trace_id=? LIMIT 1").get(traceId) as Record<string, unknown> | undefined;
    assert.equal(trace?.actual_strategy, "CODE_TRACE");
    assert.ok(["EXPLICIT", "OBSERVED"].includes(String(trace?.attribution_method)));
    assert.equal(trace?.session_id, "executor");
    const outcome = fx.store.db.prepare("SELECT strategy,session_id FROM experience_brain_outcomes WHERE trace_id=? ORDER BY occurred_at DESC LIMIT 1").get(traceId) as Record<string, unknown> | undefined;
    assert.equal(outcome?.strategy, "CODE_TRACE");
    assert.equal(outcome?.session_id, "executor");
  } finally { fx.close(); }
});

test("verified collective skill results use current procedural retrieval and exclude unverified or revoked rows", () => {
  const fx = fixture("collective-skill");
  const priorMapDir = process.env.BBDB_CODEBASE_MAP_DIR;
  const mapDir = join(fx.base, "map");
  try {
    mkdirSync(join(fx.root, "src"), { recursive: true });
    writeFileSync(join(fx.root, "package.json"), JSON.stringify({ name: "collective-skill-fixture", type: "module" }), "utf8");
    writeFileSync(join(fx.root, "src", "resolver.ts"), "export function resolveEdge(value: string): string { return value; }\n", "utf8");
    process.env.BBDB_CODEBASE_MAP_DIR = mapDir;
    assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapDir, rebuild: true }).status, "PASS");
    ensureProceduralSkillStorage(fx.experience);
    const skillId = "pskill_collective_verified";
    const payload = {
      format: "blackbird-procedural-skill-v1", format_version: 1,
      identity: { skill_id: skillId, name: "Resolve parser edge", description: "Resolve parser edge regression", category: "resolver" },
      applicability: { task_type: ["resolver", "parser"], signals: ["resolver", "parser", "edge"], related_errors: [], files: ["src/resolver.ts"], symbols: ["resolveEdge"], tests: [], preconditions: [], forbidden: [], required_tools: ["read", "test"], project: fx.identity.project_id, root_key: "", map_revision: null },
      inputs: { required: [], state: [], configuration: [], checks_before_start: [] },
      procedure: { steps: [{ id: "step-1", position: 1, goal: "Inspect resolver", action: "Inspect resolver", tool_hints: ["read"], inputs: [], expected_observation: "edge is present", success_criteria: ["resolver test passes"], failure_signals: [], failure_branch: "stop", evidence_refs: ["skill-evidence"] }], expected_results: ["resolver test passes"], completion_criteria: ["resolver test passes"], verification_checks: ["resolver test passes"] },
      recovery: { known_failures: [], alternatives: [], stop_conditions: [], rollback: [], refuse_when: [] },
      evidence: { investigation_id: "collective-investigation", observation_ids: [], probe_ids: [], causal_link_ids: [], memory_refs: [], source_refs: ["collective-evidence"], revision: null, counterevidence: [] }, unresolved_questions: [],
    };
    const mapRevision = String((refreshCodebaseMap(fx.root, { cacheDir: mapDir }).map as Record<string, unknown> | undefined)?.revision ?? "");
    const rootKey = currentCodebaseMapIdentity(fx.root).root_key;
    payload.applicability.root_key = rootKey;
    payload.applicability.map_revision = mapRevision;
    payload.evidence.revision = mapRevision;
    fx.experience.db.prepare(`INSERT INTO experience_skill_procedures(
      skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
      expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
      build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at,
      procedural_format,procedural_root,procedural_name,procedural_category,procedural_status,procedural_payload_json,
      procedural_source_investigation_id,procedural_source_memory_refs_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      skillId, 1, fx.identity.project_id, rootKey, "ATOMIC", "resolver", "VERIFIED", JSON.stringify(["resolver", "parser", "edge"]), "[]", JSON.stringify(payload.procedure.steps), JSON.stringify(payload.procedure.expected_results), "[]", JSON.stringify(payload.procedure.verification_checks), "[]", JSON.stringify(["collective-evidence"]), "[]", "[]", mapRevision, JSON.stringify({ verified: true }), null, "collective verified fixture", null, new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), payload.format, fx.root, payload.identity.name, payload.identity.category, "VERIFIED", JSON.stringify(payload), "collective-investigation", "[]",
    );
    presence(fx, fx.identity, "skill-source");
    presence(fx, fx.identity, "skill-recipient");
    const evA = evidence(fx, "task-skill", "skill-a", "skill-a", "rev-skill");
    const evB = evidence(fx, "task-skill", "skill-b", "skill-b", "rev-skill");
    const source = ingest(fx, fx.identity, String(event(fx, fx.identity, "skill-source", "skill-source", { category: "SKILL_RESULT", task_id: "task-skill", revision: "rev-skill", strategy: "SKILL_FIRST", outcome: "SUCCESS", skill_id: skillId, skill_version: 1 }, [evA]).event_id));
    const verifier = ingest(fx, fx.identity, String(event(fx, fx.identity, "skill-recipient", "skill-verifier", { category: "VERIFICATION", task_id: "task-skill", revision: "rev-skill", strategy: "SKILL_FIRST", verifier_strategy: "TEST_FIRST", outcome: "SUCCESS", skill_id: skillId, skill_version: 1 }, [evB]).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(source.collective_id), String(verifier.collective_id)] });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const currentRevision = currentCodebaseMapIdentity(fx.root).revision;
    fx.experience.db.prepare("UPDATE experience_skill_procedures SET map_revision=? WHERE skill_id=? AND version=1").run(currentRevision, skillId);
    const directSkillSearch = searchProceduralSkills(fx.experience, { task: "resolver parser edge", project: fx.identity.project_id, root: fx.root, limit: 2 });
    assert.equal(directSkillSearch.status, "OK", JSON.stringify(directSkillSearch));
    const retrieved = collectiveVerifiedSkills({ db: fx.store.db, identity: fx.identity, experienceStore: fx.experience, task: "resolver parser edge", collective_id: String(fused.collective_id) });
    assert.equal(retrieved.status, "OK", JSON.stringify(retrieved));
    assert.equal((retrieved.results as unknown[]).length, 1);
    fx.store.db.prepare("UPDATE experience_brain_collective_events SET provenance_json=? WHERE collective_id=?").run(JSON.stringify({ evidence_registered: false }), String(fused.collective_id));
    const unverified = collectiveVerifiedSkills({ db: fx.store.db, identity: fx.identity, experienceStore: fx.experience, task: "resolver parser edge", collective_id: String(fused.collective_id) });
    assert.equal(unverified.status, "NO_MATCH");
    fx.store.db.prepare("UPDATE experience_brain_collective_events SET status='REVOKED',revoked_at=? WHERE collective_id=?").run(new Date().toISOString(), String(fused.collective_id));
    const revoked = collectiveVerifiedSkills({ db: fx.store.db, identity: fx.identity, experienceStore: fx.experience, task: "resolver parser edge", collective_id: String(fused.collective_id) });
    assert.equal(revoked.status, "NO_MATCH");
  } finally {
    if (priorMapDir === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR; else process.env.BBDB_CODEBASE_MAP_DIR = priorMapDir;
    fx.close();
  }
});

test("two SQLite handles publish one collective projection for a repeated source", async () => {
  const fx = fixture("ingest-race");
  const second = new DatabaseSync(join(fx.base, "blackbird.db"));
  try {
    presence(fx, fx.identity, "race-agent");
    const published = event(fx, fx.identity, "race-agent", "race-source", {
      task_id: "task-race", revision: "rev-race", strategy: "TEST_FIRST",
    }, [evidence(fx, "task-race", "race-evidence")]);
    const results = await Promise.all([
      Promise.resolve(ingest(fx, fx.identity, String(published.event_id))),
      Promise.resolve(ingest({ ...fx, store: { ...fx.store, db: second } } as ReturnType<typeof fixture>, fx.identity, String(published.event_id))),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["DUPLICATE", "RECORDED"]);
    const count = Number((fx.store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_collective_events WHERE source_event_id=?").get(String(published.event_id)) as { n: number }).n);
    assert.equal(count, 1);
  } finally {
    second.close();
    fx.close();
  }
});

