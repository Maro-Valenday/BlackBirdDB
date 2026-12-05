import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { portableBase } from "./support/portable.ts";

import { aggregateCloudValidationCalls, aggregateCodexCallTotals, aggregatePilotEvidence, aggregatePilotReports, aggregateValidationStatus, candidateSummary, cloudCallTotalsAcceptance, cloudSummary, codexProviderTimeoutMs, exclusiveWrite, commandEvidence, recoveryReportEvidence, reportPath, selfEvolutionAcceptance, selfImprovementAcceptance, cloudValidationChildNeedsRun, readCloudValidationManifest, recoverCloudValidationChild, requireExplicitCodexModel, writeCloudValidationManifest } from "../scripts/bae-v15-validation.ts";
import { traceSummary } from "../scripts/bae-v15-cloud-recovery.ts";
import { pilotCoverage } from "../scripts/bae-v13-pilot.ts";

const REPO_TEMP_ROOT = resolve(portableBase(), "bae-v1.5.1", "validation-tests");
function repoTemp(prefix: string): string {
  mkdirSync(REPO_TEMP_ROOT, { recursive: true });
  return mkdtempSync(join(REPO_TEMP_ROOT, prefix));
}

function observedCall(callId: string, outcome: "SUCCESS" | "ERROR" = "SUCCESS", taskId = "task-1"): Record<string, unknown> {
  const completed = outcome === "SUCCESS";
  return {
    callId,
    taskId,
    providerId: "codex",
    model: "codex-test",
    purpose: "bounded read-only investigation",
    remainingBudgetMs: 100,
    threadId: "thread-1",
    startedAt: new Date(0).toISOString(),
    durationMs: 10,
    timeoutOwner: "provider_call",
    outcome,
    ...(completed ? {} : { errorCode: "BAE_CODEX_TIMEOUT" }),
    firstEventAtMs: 1,
    ...(completed ? { terminalEventAtMs: 8, parsedAtMs: 9, validatedAtMs: 9, terminalEventReceived: true } : {}),
    stages: [
      { stage: "provider.call.started", atMs: 0, remainingBudgetMs: 100 },
      ...(completed ? [
        { stage: "sdk.event.turn.completed", atMs: 8 },
        { stage: "response.parsed", atMs: 9 },
        { stage: "response.validated", atMs: 9 },
        { stage: "provider.call.completed", atMs: 10 },
      ] : [{ stage: "provider.call.failed", atMs: 10 }]),
    ],
  };
}

const fingerprintEvidence = {
  production_unchanged: true,
  production_fingerprint_available: true,
  production_fingerprint: {
    before: { treeHash: "tree-1", primaryHash: "primary-1" },
    after: { treeHash: "tree-1", primaryHash: "primary-1" },
    changed_files: { count: 0, paths: [] },
  },
};

test("cloud validation manifest persists partial progress and skips completed children", () => {
  const root = repoTemp("cloud-manifest-");
  try {
    const path = join(root, "cloud-progress.json");
    const result = { command: "node scripts/bae.ts smoke-cycle --provider codex", status: 0, signal: null, timedOut: false, stdout: "{\"status\":\"PASS\"}", stderr: "", durationMs: 12 };
    const manifest = {
      schemaVersion: 1 as const,
      runId: "run-1",
      children: {
        smoke: { status: "COMPLETED" as const, command: result.command, logPath: join(root, "smoke.json"), result, updatedAt: new Date().toISOString() },
        recovery: { status: "RUNNING" as const, command: "node scripts/bae-v15-cloud-recovery.ts --provider codex", logPath: join(root, "recovery.json"), updatedAt: new Date().toISOString() },
      },
      updatedAt: new Date().toISOString(),
    };
    writeCloudValidationManifest(path, manifest);
    const loaded = readCloudValidationManifest(path);
    assert.ok(loaded);
    assert.equal(cloudValidationChildNeedsRun(loaded, "smoke"), false, "completed child must not be invoked again");
    assert.equal(cloudValidationChildNeedsRun(loaded, "recovery"), true, "interrupted child must be resumed");
    assert.equal(cloudValidationChildNeedsRun(loaded, "capability"), true, "unstarted child must run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cloud validation manifest rejects malformed progress instead of treating it as completed", () => {
  const root = repoTemp("cloud-manifest-invalid-");
  try {
    const path = join(root, "cloud-progress.json");
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, runId: "run-1", updatedAt: new Date().toISOString(), children: { smoke: { status: "COMPLETED", command: "bad", logPath: "bad", result: { status: 0 } } } }), "utf8");
    assert.equal(readCloudValidationManifest(path), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("completed pilot child with a missing report remains runnable", () => {
  const root = repoTemp("cloud-manifest-report-");
  try {
    const path = join(root, "cloud-progress.json");
    const manifest = {
      schemaVersion: 1 as const,
      runId: "run-1",
      children: {
        capability: {
          status: "COMPLETED" as const,
          command: "node scripts/bae-v13-pilot.ts --only capability --provider codex",
          logPath: join(root, "capability.log.json"),
          reportPath: join(root, "missing-report.json"),
          result: { command: "node scripts/bae-v13-pilot.ts", status: 0, signal: null, timedOut: false, stdout: "{\"status\":\"PASS\"}", stderr: "", durationMs: 1 },
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    };
    writeCloudValidationManifest(path, manifest);
    const loaded = readCloudValidationManifest(path);
    assert.ok(loaded);
    assert.equal(cloudValidationChildNeedsRun(loaded, "capability"), true);
    writeFileSync(manifest.children.capability.reportPath, JSON.stringify({ status: "PASS", experiments: { capability: { status: "PASS" } } }), "utf8");
    const withReport = readCloudValidationManifest(path);
    assert.ok(withReport);
    assert.equal(cloudValidationChildNeedsRun(withReport, "capability"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("running pilot child with a valid report is recovered without another invocation", () => {
  const root = repoTemp("cloud-manifest-recover-");
  try {
    const reportPath = join(root, "capability.json");
    writeFileSync(reportPath, JSON.stringify({ version: "BAE-V1.3", status: "PASS", provider_selector: "codex", selected_experiment: "capability", experiments: { capability: { status: "PASS" } } }), "utf8");
    const manifest = {
      schemaVersion: 1 as const,
      runId: "run-1",
      children: {
        capability: {
          status: "RUNNING" as const,
          command: "node scripts/bae-v13-pilot.ts --only capability --provider codex",
          logPath: join(root, "capability.log.json"),
          reportPath,
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    };
    const recovered = recoverCloudValidationChild(manifest, "capability");
    assert.ok(recovered);
    assert.equal(recovered.reportPath, reportPath);
    assert.equal(recovered.result.status, 0);
    assert.equal(JSON.parse(recovered.result.stdout).report_path, reportPath);
    const completed = { ...manifest, children: { capability: { ...manifest.children.capability, status: "COMPLETED" as const, result: recovered.result } } };
    assert.equal(cloudValidationChildNeedsRun(completed, "capability"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("running pilot child with malformed report is not recovered", () => {
  const root = repoTemp("cloud-manifest-recover-invalid-");
  try {
    const reportPath = join(root, "capability.json");
    writeFileSync(reportPath, JSON.stringify({ experiments: {} }), "utf8");
    const manifest = {
      schemaVersion: 1 as const,
      runId: "run-1",
      children: {
        capability: { status: "RUNNING" as const, command: "pilot", logPath: join(root, "capability.log.json"), reportPath, updatedAt: new Date().toISOString() },
      },
      updatedAt: new Date().toISOString(),
    };
    assert.equal(recoverCloudValidationChild(manifest, "capability"), undefined);
    assert.equal(cloudValidationChildNeedsRun(manifest, "capability"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("running pilot child with blocked report recovers as a failed wrapper", () => {
  const root = repoTemp("cloud-manifest-recover-blocked-");
  try {
    const reportPath = join(root, "candidate.json");
    writeFileSync(reportPath, JSON.stringify({ version: "BAE-V1.3", status: "BLOCKED", provider_selector: "codex", selected_experiment: "self-evolution", experiments: { self_evolution: { status: "BLOCKED" } } }), "utf8");
    const manifest = {
      schemaVersion: 1 as const,
      runId: "run-1",
      children: {
        "self-evolution": { status: "RUNNING" as const, command: "pilot", logPath: join(root, "candidate.log.json"), reportPath, updatedAt: new Date().toISOString() },
      },
      updatedAt: new Date().toISOString(),
    };
    const recovered = recoverCloudValidationChild(manifest, "self-evolution");
    assert.ok(recovered);
    assert.equal(recovered.result.status, 2);
    assert.equal(JSON.parse(recovered.result.stdout).selected_experiment_status, "BLOCKED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("aggregate preserves partial coverage and counts cloud outcomes without double counting", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "capability",
    not_run_experiments: ["candidate", "recovery"],
    experiments: {
      capability: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: { calls: 3, successfulCalls: 2, failedCalls: 1, cancelledCalls: 0 },
        first_diagnostics: { calls: 2, successfulCalls: 2 },
        capability_tool_events: [{ id: 1 }, { id: 2 }],
      },
    },
  });
  const capability = (report.experiments as Record<string, Record<string, unknown>>).capability;
  assert.deepEqual(report.not_run_experiments, ["candidate", "recovery"]);
  assert.equal(capability.calls, 3);
  assert.equal(capability.successful_calls, 2);
  assert.deepEqual(capability.conflicts, ["direct_vs_nested_call_counts", "missing_call_provenance"]);
  assert.equal(capability.real_evidence, false);
  assert.ok((report.conflicts as string[]).includes("duplicate_call_ids") === false);
});

test("aggregate detects duplicate call ids and excludes mock or synthetic evidence", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    selected_experiment: "candidate",
    experiments: {
      candidate: {
        status: "PASS",
        provider: "codex",
        provider_id: "codex",
        real_cloud_inference: true,
        mock_calls: 1,
        call_events: [{ call_id: "c1" }, { call_id: "c1" }],
        diagnostics: { calls: 2, successfulCalls: 2 },
      },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.real_evidence, false);
  assert.ok((candidate.conflicts as string[]).includes("duplicate_call_ids"));
  assert.equal(candidate.duplicate_call_ids, 1);
});

test("evidence-bound NO_CHANGE remains distinguishable from an incomplete candidate", () => {
  const report = aggregatePilotEvidence({
    status: "NO_CHANGE",
    selected_experiment: "candidate",
    experiments: {
      candidate: {
        status: "NO_CHANGE",
        provider_id: "codex",
        real_cloud_inference: true,
        no_change_verified: true,
        no_change_evidence_bound: true,
        ...fingerprintEvidence,
        no_change_evidence_refs: ["source:src/core/autonomous-engineer.ts"],
        diagnostics: {
          calls: 2,
          successfulCalls: 2,
          call_events: [
            { callId: "codex-call-1", taskId: "task-1", threadId: "thread-1", providerId: "codex", model: "codex-test", startedAt: new Date(0).toISOString(), firstEventAtMs: 1, terminalEventAtMs: 8, parsedAtMs: 9, durationMs: 10, stages: [{ stage: "provider.call.started" }, { stage: "sdk.event.turn.completed" }, { stage: "response.parsed" }, { stage: "response.validated" }, { stage: "provider.call.completed" }], outcome: "SUCCESS", terminalEventReceived: true, validatedAtMs: 9 },
            { callId: "codex-call-2", taskId: "task-1", threadId: "thread-1", providerId: "codex", model: "codex-test", startedAt: new Date(0).toISOString(), firstEventAtMs: 1, terminalEventAtMs: 9, parsedAtMs: 10, durationMs: 11, stages: [{ stage: "provider.call.started" }, { stage: "sdk.event.turn.completed" }, { stage: "response.parsed" }, { stage: "response.validated" }, { stage: "provider.call.completed" }], outcome: "SUCCESS", terminalEventReceived: true, validatedAtMs: 10 },
          ],
        },
      },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.status, "NO_CHANGE");
  assert.equal(candidate.real_evidence, true);
  assert.equal(selfEvolutionAcceptance(candidate), "NO_CHANGE");
});

test("candidate summary preserves evidence-bound NO_CHANGE fields", () => {
  const root = repoTemp("no-change-summary-");
  try {
    const path = join(root, "self-evolution.json");
    writeFileSync(path, JSON.stringify({
      report_path: path,
      status: "PASS",
      scope: "PARTIAL",
      selected_experiment: "self-evolution",
      selected_experiment_status: "NO_CHANGE",
      not_run_experiments: ["repair"],
      experiments: {
        self_evolution: {
          status: "NO_CHANGE",
          provider_id: "codex",
          real_cloud_inference: true,
          real_evidence: true,
          ...fingerprintEvidence,
          no_change_verified: true,
          no_change_evidence_bound: true,
          no_change_evidence_refs: ["source:src/core/autonomous-engineer.ts"],
          diagnostics: {
            calls: 1,
            successfulCalls: 1,
            failedCalls: 0,
            cancelledCalls: 0,
            call_events: [{
              callId: "codex-call-summary",
              taskId: "task-summary",
              threadId: "thread-summary",
              providerId: "codex",
              model: "codex-test",
              startedAt: new Date(0).toISOString(),
              firstEventAtMs: 1,
              terminalEventAtMs: 2,
              parsedAtMs: 3,
              validatedAtMs: 3,
              durationMs: 3,
              terminalEventReceived: true,
              outcome: "SUCCESS",
              stages: [
                { stage: "provider.call.started" },
                { stage: "sdk.event.turn.completed" },
                { stage: "response.parsed" },
                { stage: "response.validated" },
                { stage: "provider.call.completed" },
              ],
            }],
          },
        },
      },
    }), "utf8");
    const summary = candidateSummary(path);
    assert.equal(summary.status, "NO_CHANGE");
    assert.equal(summary.no_change_verified, true);
    assert.equal(summary.no_change_evidence_bound, true);
    assert.deepEqual(summary.no_change_evidence_refs, ["source:src/core/autonomous-engineer.ts"]);
    assert.equal(selfEvolutionAcceptance(summary), "NO_CHANGE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("counter-only cloud evidence is rejected without observed call provenance", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    selected_experiment: "candidate",
    experiments: {
      candidate: { status: "PASS", provider_id: "codex", real_cloud_inference: true, diagnostics: { calls: 1, successfulCalls: 1 } },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.real_evidence, false);
  assert.ok((candidate.conflicts as string[]).includes("missing_call_provenance"));
  assert.equal(selfEvolutionAcceptance(candidate), "INCOMPLETE");
});

test("aggregate conflicts are propagated to selected experiment status", () => {
  const run = (path: string, selected: string) => ({
    report_path: path,
    status: "PASS",
    selected_experiment: selected,
    experiments: { candidate: { status: "PASS", provider_id: "codex", real_cloud_inference: true, diagnostics: { calls: 1, successfulCalls: 1, lastTrace: { startedAt: "x", durationMs: 1, stages: [{ stage: "sdk.event.turn.completed" }, { stage: "provider.call.completed" }] } } } },
  });
  const report = aggregatePilotReports([run("run-a.json", "candidate"), run("run-b.json", "capability"), run("RUN-A.JSON", "candidate")]);
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.status, "INCOMPLETE");
  assert.ok((candidate.conflicts as string[]).includes("duplicate_report_paths"));
  assert.ok((candidate.conflicts as string[]).includes("cross_run_selected_experiment_conflict"));
});

test("call outcome and event counts must partition attempts", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    selected_experiment: "candidate",
    experiments: {
      candidate: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        call_events: [{ call_id: "c1" }],
        diagnostics: { calls: 2, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, lastTrace: { startedAt: "x", durationMs: 1, stages: [{ stage: "sdk.event.turn.completed" }, { stage: "provider.call.completed" }] } },
      },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.ok((candidate.conflicts as string[]).includes("call_outcome_counts_incomplete"));
  assert.ok((candidate.conflicts as string[]).includes("call_event_count_mismatch"));
  assert.equal(candidate.real_evidence, false);
});

test("wrapper PASS cannot promote missing cloud or candidate evidence", () => {
  assert.equal(selfEvolutionAcceptance({ status: "INCOMPLETE" }), "INCOMPLETE");
  assert.equal(selfImprovementAcceptance({ status: "INCOMPLETE" }), "INCOMPLETE");
  const missing = { status: "PASS", provider_id: "codex", real_cloud_inference: true, ...fingerprintEvidence };
  assert.equal(selfEvolutionAcceptance(missing), "FAIL");
  assert.equal(selfImprovementAcceptance({ ...missing, no_change_verified: true }), "FAIL");
  const accepted = { ...missing, real_evidence: true, candidate_application: "APPLIED_IN_LAB", candidate_evidence: true, candidate_paths_valid: true, task_outcome: "COMPLETED" };
  assert.equal(selfEvolutionAcceptance(accepted), "PASS");
  assert.equal(selfEvolutionAcceptance({ ...missing, real_evidence: true, candidate_application: "NO_CHANGE", no_change_verified: true, no_change_evidence_bound: true }), "FAIL");
});

test("production unchanged without a measured before/after fingerprint is not accepted", () => {
  const incomplete = { status: "NO_CHANGE", provider_id: "codex", real_cloud_inference: true, real_evidence: true, production_unchanged: true, no_change_verified: true, no_change_evidence_bound: true, no_change_evidence_refs: ["source:x"] };
  assert.equal(selfEvolutionAcceptance(incomplete), "FAIL");
  assert.equal(selfImprovementAcceptance(incomplete), "FAIL");
});

test("empty or malformed pilot evidence is incomplete", () => {
  const report = aggregatePilotEvidence({ status: "PASS", experiments: {} });
  assert.ok((report.conflicts as string[]).includes("missing_experiment_evidence"));
  assert.equal((report.experiments as Record<string, unknown>).candidate, undefined);
});

test("evidence-backed accepted and rejected evolution decisions complete the pilot gate without losing their decision", () => {
  const common = { provider_id: "codex", real_cloud_inference: true, real_evidence: true, ...fingerprintEvidence, candidate_evidence: true, candidate_paths_valid: true, task_outcome: "COMPLETED" };
  const accepted = { ...common, status: "CANDIDATE_ACCEPTED", candidate_application: "APPLIED_IN_LAB" };
  const rejected = { ...common, status: "CANDIDATE_REJECTED", candidate_application: "REJECTED" };
  assert.equal(selfEvolutionAcceptance(accepted), "PASS");
  assert.equal(selfEvolutionAcceptance(rejected), "PASS");
  assert.equal(selfEvolutionAcceptance({ ...rejected, candidate_evidence: false }), "FAIL");
  const aggregate = aggregatePilotEvidence({
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "self-evolution",
    not_run_experiments: ["repair", "investigation", "candidate", "capability", "recovery"],
    experiments: { self_evolution: rejected },
  });
  assert.deepEqual(aggregate.conflicts, []);
  assert.equal((aggregate.experiments as Record<string, Record<string, unknown>>).self_evolution?.status, "CANDIDATE_REJECTED");
});

test("source NOT_MEASURED conflicts with a selected terminal status", () => {
  const report = aggregatePilotEvidence({
    status: "NOT_MEASURED",
    selected_experiment: "capability",
    experiments: { capability: { status: "PASS", provider_id: "codex", real_cloud_inference: true, diagnostics: { calls: 1, successfulCalls: 1 } } },
  });
  assert.ok((report.conflicts as string[]).includes("report_vs_selected_status"));
});

test("explicit selected experiment status must match its result while older reports remain compatible", () => {
  const conflict = aggregatePilotEvidence({
    status: "BLOCKED",
    scope: "PARTIAL",
    selected_experiment: "self-evolution",
    selected_experiment_status: "NOT_RUN",
    not_run_experiments: [],
    experiments: { self_evolution: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } },
  });
  assert.ok((conflict.conflicts as string[]).includes("selected_experiment_status_mismatch"));
  assert.equal((conflict.experiments as Record<string, Record<string, unknown>>).self_evolution.status, "INCOMPLETE");

  const matchingAlias = aggregatePilotEvidence({
    status: "BLOCKED",
    scope: "PARTIAL",
    selected_experiment: "self-evolution",
    selected_experiment_status: "BLOCKED",
    not_run_experiments: [],
    experiments: { self_evolution: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } },
  });
  assert.deepEqual(matchingAlias.conflicts, []);

  const older = aggregatePilotEvidence({
    status: "BLOCKED",
    scope: "PARTIAL",
    selected_experiment: "self-evolution",
    not_run_experiments: [],
    experiments: { self_evolution: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } },
  });
  assert.deepEqual(older.conflicts, []);
});

test("explicit selected status without a matching experiment result is a conflict", () => {
  const report = aggregatePilotEvidence({
    status: "BLOCKED",
    scope: "PARTIAL",
    selected_experiment: "self-evolution",
    selected_experiment_status: "BLOCKED",
    not_run_experiments: [],
    experiments: {},
  });
  assert.ok((report.conflicts as string[]).includes("selected_experiment_status_without_result"));
});

test("report status is compared only with the selected experiment", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    selected_experiment: "capability",
    experiments: {
      capability: { status: "PASS", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } },
      candidate: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } },
    },
  });
  const experiments = report.experiments as Record<string, Record<string, unknown>>;
  assert.equal((experiments.capability.conflicts as string[]).includes("report_vs_selected_status"), false);
  assert.equal((experiments.candidate.conflicts as string[]).includes("report_vs_selected_status"), false);
});

test("full report status cannot hide an unselected blocked experiment", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    scope: "FULL",
    selected_experiment: "candidate",
    experiments: {
      candidate: { status: "PASS", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } },
      recovery: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } },
    },
  });
  assert.ok((report.conflicts as string[]).includes("full_report_status_mismatch"));
});

test("aggregate merges independent runs, drops repeated report paths, and exposes conflicts", () => {
  const run = (path: string, status: string, calls: number) => ({
    report_path: path,
    status,
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: ["recovery"],
    experiments: {
      candidate: {
        status,
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: { calls, successfulCalls: calls },
      },
    },
  });
  const report = aggregatePilotReports([run("run-a.json", "PASS", 2), run("run-a.json", "PASS", 2), run("run-b.json", "BLOCKED", 3)]);
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(report.run_count, 2);
  assert.equal(report.duplicate_reports, 1);
  assert.equal(candidate.calls, 5);
  assert.equal(candidate.status, "INCOMPLETE");
  assert.ok(((report.experiments as Record<string, Record<string, unknown>>).candidate.conflicts as string[]).includes("missing_call_provenance"));
  assert.deepEqual(report.unexecuted_checks, ["recovery"]);
});

test("independent partial runs for different experiments do not conflict", () => {
  const report = aggregatePilotReports([
    { report_path: "capability.json", status: "PASS", scope: "PARTIAL", selected_experiment: "capability", not_run_experiments: ["candidate"], experiments: { capability: { status: "PASS", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } } },
    { report_path: "candidate.json", status: "BLOCKED", scope: "PARTIAL", selected_experiment: "candidate", not_run_experiments: ["capability"], experiments: { candidate: { status: "BLOCKED", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } } },
  ]);
  assert.deepEqual(report.conflicts, []);
  assert.equal((report.experiments as Record<string, Record<string, unknown>>).capability.status, "PASS");
  assert.equal((report.experiments as Record<string, Record<string, unknown>>).candidate.status, "BLOCKED");
  assert.equal(report.selected_experiment, null);
  assert.deepEqual(report.unexecuted_checks, []);
});

test("self-evolution selected name resolves its underscore experiment key and corrects the matching not-run alias", () => {
  const root = repoTemp("self-evolution-alias-");
  try {
    const path = join(root, "pilot.json");
    writeFileSync(path, JSON.stringify({
      report_path: "self-evolution-run.json",
      status: "NO_CHANGE",
      scope: "PARTIAL",
      selected_experiment: "self-evolution",
      not_run_experiments: ["repair", "self-evolution", "candidate"],
      experiments: { self_evolution: { status: "NO_CHANGE", provider_id: "codex", no_change_verified: true } },
    }), "utf8");
    const result = candidateSummary(path);
    assert.equal(result.selected_experiment, "self-evolution");
    assert.equal(result.selected_status, "NO_CHANGE");
    assert.equal(result.status, "NO_CHANGE");
    assert.deepEqual(result.unexecuted_checks, ["repair", "candidate"]);
    assert.equal(result.not_run_name_alias_corrected, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("partial report cannot list a measured blocked experiment as not run and remain PASS", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: ["recovery"],
    experiments: {
      candidate: { status: "PASS", diagnostics: { calls: 0 } },
      recovery: { status: "BLOCKED", diagnostics: { calls: 0 } },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  const recovery = (report.experiments as Record<string, Record<string, unknown>>).recovery;
  assert.equal(candidate.status, "INCOMPLETE");
  assert.equal(recovery.selected_status, "BLOCKED");
  assert.ok((report.conflicts as string[]).includes("not_run_experiment_has_result"));
});

test("cross-report duplicate call ids count one observed outcome and surface a top-level conflict", () => {
  const run = (path: string) => ({
    report_path: path,
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: [],
    experiments: {
      candidate: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: { calls: 1, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, call_events: [observedCall("same-call")] },
      },
    },
  });
  const report = aggregatePilotReports([run("run-a.json"), run("run-b.json")]);
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.calls, 1);
  assert.equal(candidate.successful_calls, 1);
  assert.equal(candidate.failed_calls, 0);
  assert.equal(candidate.status, "INCOMPLETE");
  assert.ok((report.conflicts as string[]).includes("duplicate_call_ids"));
  assert.equal((candidate.call_events as Record<string, unknown>[]).length, 1);
});

test("duplicate call id with contradictory outcomes is counted once and rejected", () => {
  const run = (path: string, outcome: "SUCCESS" | "ERROR", status: string) => ({
    report_path: path,
    status,
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: [],
    experiments: {
      candidate: {
        status,
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: { calls: 1, successfulCalls: outcome === "SUCCESS" ? 1 : 0, failedCalls: outcome === "ERROR" ? 1 : 0, cancelledCalls: 0, call_events: [observedCall("same-call", outcome)] },
      },
    },
  });
  const report = aggregatePilotReports([run("run-success.json", "SUCCESS", "PASS"), run("run-failure.json", "ERROR", "FAIL")]);
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.calls, 1);
  assert.equal(candidate.successful_calls, 1);
  assert.equal(candidate.failed_calls, 0);
  assert.ok((candidate.conflicts as string[]).includes("duplicate_call_outcome_conflict"));
  assert.ok((report.conflicts as string[]).includes("duplicate_call_outcome_conflict"));
});

test("candidate summary exposes bounded per-call provenance without prompt or response data", () => {
  const root = repoTemp("call-provenance-");
  try {
    const path = join(root, "pilot.json");
    const trace = { ...observedCall("safe-call"), prompt: "PRIVATE PROMPT", response: "PRIVATE RESPONSE" };
    writeFileSync(path, JSON.stringify({
      report_path: "trace-run.json",
      status: "PASS",
      scope: "PARTIAL",
      selected_experiment: "candidate",
      not_run_experiments: [],
      experiments: { candidate: { status: "PASS", provider_id: "codex", real_cloud_inference: true, diagnostics: { calls: 1, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, call_events: [trace] } } },
    }), "utf8");
    const result = candidateSummary(path);
    const events = result.call_events as Record<string, unknown>[];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.task_id, "task-1");
    assert.equal(events[0]?.call_id, "safe-call");
    assert.equal(events[0]?.provider_id, "codex");
    assert.equal(events[0]?.purpose, "bounded read-only investigation");
    assert.equal(events[0]?.remaining_budget_ms, 100);
    assert.equal(((events[0]?.stages as Record<string, unknown>[])[0])?.remaining_budget_ms, 100);
    assert.equal(events[0]?.timeout_owner, "provider_call");
    assert.equal(JSON.stringify(result).includes("PRIVATE PROMPT"), false);
    assert.equal(JSON.stringify(result).includes("PRIVATE RESPONSE"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("successful call evidence requires SDK terminal and validation stages", () => {
  const report = aggregatePilotEvidence({
    status: "PASS",
    selected_experiment: "candidate",
    experiments: {
      candidate: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: {
          calls: 1,
          successfulCalls: 1,
          call_events: [{ callId: "fake", taskId: "task", threadId: "thread", providerId: "codex", startedAt: new Date(0).toISOString(), firstEventAtMs: 1, terminalEventAtMs: 2, parsedAtMs: 2, validatedAtMs: 2, durationMs: 2, terminalEventReceived: true, outcome: "SUCCESS", stages: [] }],
        },
      },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.real_evidence, false);
  assert.ok((candidate.conflicts as string[]).includes("invalid_call_provenance"));
});

test("per-experiment cloud evidence rejects a call without model provenance", () => {
  const event = { ...observedCall("model-missing-per-experiment") };
  delete event.model;
  const report = aggregatePilotEvidence({
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: [],
    experiments: {
      candidate: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        diagnostics: { calls: 1, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, call_events: [event] },
      },
    },
  });
  const candidate = (report.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.status, "INCOMPLETE");
  assert.equal(candidate.real_evidence, false);
  assert.ok((candidate.conflicts as string[]).includes("invalid_call_provenance"));
  assert.equal(selfEvolutionAcceptance(candidate), "INCOMPLETE");
  assert.equal(selfImprovementAcceptance(candidate), "INCOMPLETE");
});

test("report path rejects traversal and repository-prefix escapes", () => {
  assert.throws(() => reportPath("..\\outside-validation.json"), /inside the repository/u);
  assert.throws(() => reportPath(`${resolve(process.cwd(), "..")}${resolve(process.cwd()).endsWith("\\") ? "" : "\\"}BlackBirdDB2\\report.json`), /inside the repository/u);
});

test("exclusive report writes remain write-once", () => {
  const root = repoTemp("validator-");
  try {
    const path = join(root, "report.json");
    exclusiveWrite(path, "first");
    assert.throws(() => exclusiveWrite(path, "second"), /path collision/u);
    writeFileSync(path, "first", "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("separate cloud artifacts aggregate Codex attempts once and keep failures, cancellations, mocks, and synthetic calls distinct", () => {
  const successful = observedCall("call-success", "SUCCESS", "task-success");
  const failed = observedCall("call-failure", "ERROR", "task-failure");
  const cancelled = { ...observedCall("call-cancelled", "ERROR", "task-cancelled"), outcome: "CANCELLED" };
  const totals = aggregateCodexCallTotals([
    { name: "smoke", provider_id: "codex", calls: 2, successful_calls: 1, failed_calls: 1, call_events: [successful, failed] },
    { name: "recovery", provider_id: "codex", calls: 2, successful_calls: 1, cancelled_calls: 1, call_events: [successful, cancelled] },
    { name: "self-evolution", provider_id: "codex", calls: 1, successful_calls: 1, mock_calls: 2, synthetic_calls: 3, call_events: [successful] },
  ]);
  assert.equal(totals.attempts, 3);
  assert.equal(totals.successful_calls, 1);
  assert.equal(totals.failed_calls, 1);
  assert.equal(totals.cancelled_calls, 1);
  assert.equal(totals.mock_calls, 2);
  assert.equal(totals.synthetic_calls, 3);
  assert.equal(totals.duplicate_call_ids, 2);
  assert.deepEqual(totals.conflicts, []);
  assert.equal(totals.provenance, "observed");
});

test("Codex totals flag duplicate call IDs with conflicting identity fields", () => {
  const original = observedCall("shared-call");
  const conflicting = { ...observedCall("shared-call"), taskId: "different-task" };
  const totals = aggregateCodexCallTotals([
    { name: "first", provider_id: "codex", calls: 1, successful_calls: 1, call_events: [original] },
    { name: "second", provider_id: "codex", calls: 1, successful_calls: 1, call_events: [conflicting] },
  ]);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.duplicate_call_ids, 1);
  assert.ok((totals.conflicts as string[]).includes("duplicate_call_identity_conflict"));
  assert.equal(cloudCallTotalsAcceptance(totals), "INCOMPLETE");
});

test("Codex totals reject one task id reused by distinct calls across runs", () => {
  const totals = aggregateCodexCallTotals([
    { name: "run-a", provider_id: "codex", calls: 1, successful_calls: 1, call_events: [observedCall("run-a-call", "SUCCESS", "reused-task")] },
    { name: "run-b", provider_id: "codex", calls: 1, successful_calls: 1, call_events: [observedCall("run-b-call", "SUCCESS", "reused-task")] },
  ]);
  assert.equal(totals.attempts, 2);
  assert.ok((totals.conflicts as string[]).includes("duplicate_task_ids_across_runs"));
  assert.equal(cloudCallTotalsAcceptance(totals), "INCOMPLETE");
});

test("aggregate validation status cannot pass an empty or unknown status set", () => {
  assert.equal(aggregateValidationStatus([]), "NOT_MEASURED");
  assert.equal(aggregateValidationStatus(["PASS", "UNKNOWN" as never]), "INCOMPLETE");
});

test("separate recovery report input preserves provider evidence and fails closed when missing", () => {
  const report = { status: "PASS", provider_id: "codex", real_cloud_inference: true, thread_resume_observed: true, prompt: "PRIVATE PROMPT", stdout: "PRIVATE OUTPUT", summary: { response: "PRIVATE RESPONSE" } };
  assert.deepEqual(recoveryReportEvidence(".tmp/recovery.json", report), {
    status: "PASS",
    provider_id: "codex",
    real_cloud_inference: true,
    thread_resume_observed: true,
    artifact_path: ".tmp/recovery.json",
    execution_evidence: "observed_command_artifact",
  });
  assert.equal(recoveryReportEvidence(".tmp/missing.json", undefined).status, "BLOCKED");
  assert.equal(recoveryReportEvidence(undefined, undefined).status, "NOT_MEASURED");
});

test("recovery report aggregation retains both real Codex calls without raw output", () => {
  const report = recoveryReportEvidence(".tmp/recovery.json", {
    status: "PASS",
    provider_id: "codex",
    real_cloud_inference: true,
    first_diagnostics: { calls: 1, successful_calls: 1, failed_calls: 0, cancelled_calls: 0, call_events: [observedCall("recovery-before-restart")] },
    second_diagnostics: { calls: 1, successful_calls: 1, failed_calls: 0, cancelled_calls: 0, call_events: [observedCall("recovery-after-restart")] },
    prompt: "PRIVATE PROMPT",
    stdout: "PRIVATE OUTPUT",
  });
  const totals = aggregateCloudValidationCalls({ smoke: {}, recovery: report, capability: {}, investigation: {}, selfEvolution: {} });
  assert.equal(totals.attempts, 2);
  assert.equal(totals.successful_calls, 2);
  assert.equal(totals.failed_calls, 0);
  assert.equal(totals.cancelled_calls, 0);
  assert.deepEqual(totals.conflicts, []);
  assert.equal(JSON.stringify(report).includes("PRIVATE"), false);
});

test("recovery report normalization accepts snake_case Codex traces as observed", () => {
  const snakeCaseSuccess = {
    call_id: "recovery-snake-call",
    task_id: "recovery-snake-task",
    provider_id: "codex",
    model: "gpt-6-luna",
    purpose: "bounded recovery probe",
    remaining_budget_ms: 800,
    thread_id: "recovery-snake-thread",
    started_at: "2026-11-11T00:00:00.000Z",
    duration_ms: 75,
    outcome: "SUCCESS",
    first_event_at_ms: 1,
    terminal_event_at_ms: 70,
    terminal_event_received: true,
    parsed_at_ms: 72,
    validated_at_ms: 73,
    stages: [
      { stage: "provider.call.started", at_ms: 0, remaining_budget_ms: 800 },
      { stage: "sdk.event.turn.completed", at_ms: 70, event_type: "turn.completed" },
      { stage: "response.parsed", at_ms: 72 },
      { stage: "response.validated", at_ms: 73 },
      { stage: "provider.call.completed", at_ms: 75 },
    ],
  };
  const report = recoveryReportEvidence(".tmp/recovery-snake.json", {
    status: "PASS",
    provider_id: "codex",
    real_cloud_inference: true,
    first_diagnostics: { calls: 1, successful_calls: 1, call_events: [snakeCaseSuccess] },
  });
  const totals = aggregateCodexCallTotals([{ name: "recovery", ...report }]);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.successful_calls, 1);
  assert.deepEqual(totals.conflicts, []);
  assert.equal(totals.provenance, "observed");
});

test("cloud recovery trace summaries retain model, purpose, thread and remaining-budget stages", () => {
  const summary = traceSummary({ call_events: [{
    callId: "codex-call-fixture",
    taskId: "bae-task-fixture",
    providerId: "codex",
    model: "gpt-6-luna",
    purpose: "bounded recovery probe",
    remainingBudgetMs: 800,
    threadId: "thread-fixture",
    timeoutMs: 120,
    startedAt: "2026-11-11T00:00:00.000Z",
    durationMs: 75,
    outcome: "SUCCESS",
    terminalEventReceived: true,
    stages: [{ stage: "sdk.event.turn.completed", atMs: 70, eventType: "turn.completed", remainingBudgetMs: 730 }],
    prompt: "PRIVATE PROMPT",
    response: "PRIVATE RESPONSE",
  }] });
  assert.equal(summary.length, 1);
  assert.equal(summary[0]?.model, "gpt-6-luna");
  assert.equal(summary[0]?.purpose, "bounded recovery probe");
  assert.equal(summary[0]?.remaining_budget_ms, 800);
  assert.equal(summary[0]?.thread_id, "thread-fixture");
  assert.deepEqual(summary[0]?.stages, [{ stage: "sdk.event.turn.completed", at_ms: 70, event_type: "turn.completed", remaining_budget_ms: 730 }]);
  assert.equal(JSON.stringify(summary).includes("PRIVATE"), false);
});

test("command evidence preserves timeout and call stages without persisting raw output or context", () => {
  const privateText = "PRIVATE PROMPT RESPONSE AND TOKEN=do-not-persist";
  const report = commandEvidence({
    command: "node scripts/bae.ts smoke-cycle --provider codex",
    status: null,
    signal: "SIGTERM",
    timedOut: true,
    stdout: `${privateText}\n${privateText}`,
    stderr: privateText,
    durationMs: 120_008,
  }, {
    status: "BLOCKED",
    provider_id: "codex",
    inference_calls: 1,
    checks: { structured_actions: true, verified_read_only_result: false, updated_state_replanned: false },
    prompt: privateText,
    response: privateText,
    provider_diagnostics: {
      calls: 1,
      successfulCalls: 0,
      failedCalls: 1,
      call_events: [{ ...observedCall("timed-out-call", "ERROR"), prompt: privateText, response: privateText }],
    },
  });
  const serialized = JSON.stringify(report);
  assert.equal(report.status, "BLOCKED");
  assert.equal(report.timed_out, true);
  assert.equal(report.timeout_owner, "external_process_wrapper");
  assert.equal(report.duration_ms, 120_008);
  assert.equal(report.stdout_bytes, Buffer.byteLength(`${privateText}\n${privateText}`, "utf8"));
  assert.equal(report.stderr_bytes, Buffer.byteLength(privateText, "utf8"));
  assert.equal(Object.hasOwn(report, "stdout"), false);
  assert.equal(Object.hasOwn(report, "stderr"), false);
  assert.equal(serialized.includes(privateText), false);
  assert.equal(serialized.includes("timed-out-call"), true);
  assert.equal(serialized.includes("provider.call.started"), true);
});

test("Codex totals count an event without a call id once and mark its provenance incomplete", () => {
  const totals = aggregateCodexCallTotals([{ name: "smoke", provider_id: "codex", calls: 1, successful_calls: 1, call_events: [{ providerId: "codex", outcome: "SUCCESS" }] }]);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.successful_calls, 1);
  assert.equal(totals.unattributed_calls, 1);
  assert.ok((totals.conflicts as string[]).includes("call_id_missing"));
  assert.equal(totals.provenance, "partial_or_conflicted");
});

test("Codex totals retain call counts but block aggregate PASS when model provenance is missing", () => {
  const event = { ...observedCall("codex-model-missing") };
  delete event.model;
  const totals = aggregateCodexCallTotals([{
    name: "smoke",
    provider_id: "codex",
    calls: 1,
    successful_calls: 1,
    call_events: [event],
  }]);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.successful_calls, 1);
  assert.equal(totals.unattributed_calls, 0);
  assert.ok((totals.conflicts as string[]).includes("call_model_missing"));
  assert.equal(totals.provenance, "partial_or_conflicted");
  assert.equal(cloudCallTotalsAcceptance(totals), "INCOMPLETE");
});

test("Codex totals reject a SUCCESS event without terminal, parsed, and validated stages", () => {
  const malformed = { ...observedCall("malformed-success"), stages: [] };
  const totals = aggregateCodexCallTotals([{
    name: "smoke",
    provider_id: "codex",
    calls: 1,
    successful_calls: 1,
    call_events: [malformed],
  }]);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.successful_calls, 1);
  assert.ok((totals.conflicts as string[]).includes("invalid_call_provenance"));
  assert.equal(totals.provenance, "partial_or_conflicted");
  assert.equal(cloudCallTotalsAcceptance(totals), "INCOMPLETE");
});

test("one observed Codex trace plus an unattributed attempt blocks aggregate PASS", () => {
  const totals = aggregateCodexCallTotals([{
    name: "smoke",
    provider_id: "codex",
    calls: 2,
    successful_calls: 2,
    call_events: [observedCall("observed-call")],
  }]);
  assert.equal(totals.attempts, 2);
  assert.equal(totals.successful_calls, 2);
  assert.equal(totals.unattributed_calls, 1);
  assert.ok((totals.conflicts as string[]).includes("call_event_provenance_incomplete"));
  assert.equal(cloudCallTotalsAcceptance(totals), "INCOMPLETE");
  assert.equal(aggregateValidationStatus(["PASS", cloudCallTotalsAcceptance(totals)]), "INCOMPLETE");
});

test("provider timeout cap never raises an explicit caller value", () => {
  assert.equal(codexProviderTimeoutMs(undefined), 120_000);
  assert.equal(codexProviderTimeoutMs("5000"), 5000);
  assert.equal(codexProviderTimeoutMs("180000"), 120_000);
  assert.throws(() => codexProviderTimeoutMs("0"), /positive finite/u);
  assert.throws(() => codexProviderTimeoutMs("invalid"), /positive finite/u);
});

test("real cloud validation requires an explicit Codex model identity", () => {
  assert.equal(requireExplicitCodexModel({ BLACKBIRD_BAE_CODEX_MODEL: " gpt-6-luna " }), "gpt-6-luna");
  assert.throws(() => requireExplicitCodexModel({}), /BAE_CODEX_MODEL_REQUIRED/u);
  assert.throws(() => requireExplicitCodexModel({ BLACKBIRD_BAE_CODEX_MODEL: "x".repeat(201) }), /BAE_CODEX_MODEL_INVALID/u);
});

test("cloud summary wrappers cannot pass when report inputs are missing or repeated", () => {
  const root = repoTemp("report-inputs-");
  try {
    const path = join(root, "candidate.json");
    const missing = join(root, "missing.json");
    writeFileSync(path, JSON.stringify({
      report_path: path,
      status: "PASS",
      scope: "PARTIAL",
      selected_experiment: "candidate",
      not_run_experiments: [],
      experiments: { candidate: { status: "PASS", provider_id: "codex", real_cloud_inference: false, diagnostics: { calls: 0 } } },
    }), "utf8");

    for (const summarize of [candidateSummary, cloudSummary]) {
      const withMissing = summarize([path, missing]);
      assert.notEqual(withMissing.status, "PASS");
      assert.deepEqual(withMissing.missing_report_paths, [missing]);

      const repeated = summarize([path, path]);
      assert.notEqual(repeated.status, "PASS");
      assert.equal(repeated.duplicate_report_paths, 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("merged pilot summaries retain mock and synthetic call totals across independent reports", () => {
  const run = (reportPath: string, callId: string, mockCalls: number, syntheticCalls: number) => ({
    report_path: reportPath,
    status: "PASS",
    scope: "PARTIAL",
    selected_experiment: "candidate",
    not_run_experiments: [],
    experiments: {
      candidate: {
        status: "PASS",
        provider_id: "codex",
        real_cloud_inference: true,
        mock_calls: mockCalls,
        synthetic_calls: syntheticCalls,
        diagnostics: { calls: 1, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, call_events: [observedCall(callId)] },
      },
    },
  });
  const aggregate = aggregatePilotReports([
    run("run-a.json", "run-a-call", 2, 3),
    run("run-b.json", "run-b-call", 4, 5),
  ]);
  const candidate = (aggregate.experiments as Record<string, Record<string, unknown>>).candidate;
  assert.equal(candidate.calls, 2);
  assert.equal(candidate.successful_calls, 2);
  assert.equal(candidate.mock_calls, 6);
  assert.equal(candidate.synthetic_calls, 8);
  assert.equal(candidate.real_evidence, false);
});

test("cloud validation call totals include all five real report sources", () => {
  const source = (name: string, callId: string) => ({
    name,
    provider_id: "codex",
    calls: 1,
    successful_calls: 1,
    failed_calls: 0,
    cancelled_calls: 0,
    call_events: [observedCall(callId, "SUCCESS", name)],
  });
  const totals = aggregateCloudValidationCalls({
    smoke: source("smoke", "smoke-call"),
    recovery: source("recovery", "recovery-call"),
    capability: source("capability", "capability-call"),
    investigation: source("investigation", "investigation-call"),
    selfEvolution: source("self-evolution", "self-evolution-call"),
  });
  assert.equal(totals.attempts, 5);
  assert.equal(totals.successful_calls, 5);
  assert.equal(totals.failed_calls, 0);
  assert.equal(totals.cancelled_calls, 0);
  assert.deepEqual(totals.conflicts, []);
});

test("cloud summaries expose selected capability and investigation calls to the cross-run aggregate", () => {
  const root = repoTemp("cloud-summary-calls-");
  try {
    const writeReport = (name: string, callId: string) => {
      const path = join(root, `${name}.json`);
      writeFileSync(path, JSON.stringify({
        status: "PASS",
        scope: "PARTIAL",
        selected_experiment: name,
        not_run_experiments: [],
        experiments: {
          [name]: {
            status: "PASS",
            provider_id: "codex",
            real_cloud_inference: true,
            diagnostics: {
              calls: 1,
              successfulCalls: 1,
              failedCalls: 0,
              cancelledCalls: 0,
              call_events: [observedCall(callId, "SUCCESS", name)],
            },
          },
        },
      }), "utf8");
      return path;
    };
    const capability = cloudSummary(writeReport("capability", "capability-call"));
    const investigation = cloudSummary(writeReport("investigation", "investigation-call"));
    assert.equal(capability.calls, 1);
    assert.equal(capability.successful_calls, 1);
    assert.equal((capability.call_events as unknown[]).length, 1);
    assert.equal(investigation.calls, 1);
    assert.equal(investigation.successful_calls, 1);

    const totals = aggregateCloudValidationCalls({
      smoke: {},
      recovery: {},
      capability,
      investigation,
      selfEvolution: {},
    });
    assert.equal(totals.attempts, 2);
    assert.equal(totals.successful_calls, 2);
    assert.equal(totals.failed_calls, 0);
    assert.equal(totals.cancelled_calls, 0);
    assert.deepEqual(totals.conflicts, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cloud summary allowlists nested experiment evidence and drops arbitrary sensitive fields", () => {
  const root = repoTemp("cloud-summary-redaction-");
  try {
    const path = join(root, "pilot.json");
    writeFileSync(path, JSON.stringify({
      report_path: path,
      status: "PASS",
      scope: "PARTIAL",
      selected_experiment: "capability",
      not_run_experiments: [],
      experiments: {
        capability: {
          status: "PASS",
          provider_id: "codex",
          real_cloud_inference: true,
          first_used_tool: true,
          second_reused_tool: true,
          secret: "PRIVATE_SECRET",
          prompt: "PRIVATE_PROMPT",
          response: "PRIVATE_RESPONSE",
          diagnostics: { calls: 1, successfulCalls: 1, failedCalls: 0, cancelledCalls: 0, call_events: [{ ...observedCall("redaction-call"), prompt: "PRIVATE_PROMPT", response: "PRIVATE_RESPONSE" }], raw_context: "PRIVATE_CONTEXT" },
        },
      },
    }), "utf8");
    const summary = cloudSummary(path);
    const nested = (summary.experiments as Record<string, Record<string, unknown>>).capability;
    assert.equal(nested.status, "PASS");
    assert.equal(nested.first_used_tool, true);
    assert.equal(nested.second_reused_tool, true);
    assert.equal("secret" in nested, false);
    assert.equal("prompt" in nested, false);
    assert.equal("response" in nested, false);
    assert.equal(JSON.stringify(summary).includes("PRIVATE_CONTEXT"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("outside report inputs fail closed without reading the path", () => {
  const outside = resolve(process.cwd(), "..", "bae-v15-outside-report-that-must-not-be-read.json");
  const summary = cloudSummary(outside);
  const candidate = candidateSummary(outside);
  assert.equal(summary.status, "NOT_RUN");
  assert.ok((summary.conflicts as string[]).includes("outside_report_inputs"));
  assert.equal(summary.report_path, null);
  assert.equal(candidate.status, "NOT_MEASURED");
  assert.ok((candidate.conflicts as string[]).includes("outside_report_inputs"));
  assert.equal(candidate.report_path, null);
});

test("manifest rejects child report and log paths outside the repository", () => {
  const root = repoTemp("cloud-manifest-outside-");
  try {
    const path = join(root, "cloud-progress.json");
    writeCloudValidationManifest(path, {
      schemaVersion: 1,
      runId: "run-outside",
      children: {
        capability: {
          status: "RUNNING",
          command: "pilot",
          logPath: resolve(process.cwd(), "..", "outside.log"),
          reportPath: resolve(process.cwd(), "..", "outside.json"),
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    });
    assert.equal(readCloudValidationManifest(path), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pilot coverage maps self-evolution to its underscore experiment key", () => {
  const coverage = pilotCoverage("self-evolution", ["repair", "investigation", "self-evolution", "candidate", "capability", "recovery"], {
    self_evolution: { status: "BLOCKED" },
  });
  assert.equal(coverage.selectedStatus, "BLOCKED");
  assert.deepEqual(coverage.notRunExperiments, ["repair", "investigation", "candidate", "capability", "recovery"]);
});
