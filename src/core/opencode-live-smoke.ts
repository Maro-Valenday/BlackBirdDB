/**
 * Disposable, opt-in AI Panic to OpenCode smoke scenario.
 *
 * This is a test harness around existing core APIs. It does not add another
 * workflow or storage layer and never writes the primary memory database.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  analyzePrompt,
  claimTask,
  createPlan,
  dispatchTask,
  getAgentProfile,
  getPlan,
  integrateTask,
  openAiPanicStore,
  saveAnalysis,
  submitResult,
  verifyTask,
} from "./ai-panic.ts";
import { listExecutionEvents } from "./evidence-ledger.ts";
import { refreshCodebaseMap } from "./codebase-map.ts";
import { checkOpenCodeReadiness } from "./opencode-readiness.ts";
import { OpenCodeDispatchAdapter, openCodeDispatchConfigFromEnv } from "./opencode-dispatch.ts";
import { sha256Hex } from "./text.ts";

export const LIVE_SMOKE_TARGET = "src/target.ts";
export const LIVE_SMOKE_ARTIFACT = "src/artifacts/ai-panic-e2e.txt";
export const LIVE_SMOKE_EXPECTED = "BBDB OpenCode smoke\n";

interface Fixture {
  root: string;
  mapCache: string;
  controlDb: string;
  primaryDb: string;
  verifyScript: string;
  artifact: string;
}

interface SnapshotEntry {
  hash: string;
}

function emit(value: Record<string, unknown>): void {
  console.log(JSON.stringify(value, null, 2));
}

function walk(root: string, current = root): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) result.push(...walk(root, path));
    else if (entry.isFile()) result.push(relative(root, path).replace(/\\/g, "/"));
  }
  return result;
}

function ignored(path: string): boolean {
  return path === "verify-artifact.mjs" || path.endsWith(".sqlite") || path.includes(".sqlite-");
}

function snapshot(root: string): Map<string, SnapshotEntry> {
  const result = new Map<string, SnapshotEntry>();
  for (const path of walk(root).filter((candidate) => !ignored(candidate))) {
    result.set(path, { hash: createHash("sha256").update(readFileSync(join(root, path))).digest("hex") });
  }
  return result;
}

function diff(before: Map<string, SnapshotEntry>, after: Map<string, SnapshotEntry>): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((path) => before.get(path)?.hash !== after.get(path)?.hash).sort();
}

function hostPaths(root: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => {
    const path = /^[A-Za-z]:[\\/]/u.test(item) || item.startsWith("/") ? resolve(item) : resolve(root, item);
    return relative(root, path).replace(/\\/g, "/");
  }))].sort();
}

function fixture(): Fixture {
  const temporaryRoot = process.env.LOCALAPPDATA === undefined ? tmpdir() : join(process.env.LOCALAPPDATA, "Temp");
  const root = mkdtempSync(join(temporaryRoot, "bbdb-opencode-live-smoke-"));
  const mapCache = mkdtempSync(join(temporaryRoot, "bbdb-opencode-live-map-"));
  const artifact = join(root, LIVE_SMOKE_ARTIFACT);
  const verifyScript = join(root, "verify-artifact.mjs");
  const controlDb = join(root, "ai-panic.sqlite");
  const primaryDb = join(root, "primary-placeholder.sqlite");
  mkdirSync(join(root, "src", "artifacts"), { recursive: true });
  writeFileSync(join(root, LIVE_SMOKE_TARGET), "export function smokeTarget(): string { return 'fixture'; }\n", "utf8");
  writeFileSync(verifyScript, [
    "import { existsSync, readFileSync } from 'node:fs';",
    `const path = ${JSON.stringify(LIVE_SMOKE_ARTIFACT)};`,
    `const expected = ${JSON.stringify(LIVE_SMOKE_EXPECTED)};`,
    "if (!existsSync(path)) process.exit(2);",
    "if (readFileSync(path, 'utf8') !== expected) process.exit(3);",
  ].join("\n") + "\n", "utf8");
  const init = spawnSync("git", ["init", "--initial-branch=main"], { cwd: root, stdio: "ignore", windowsHide: true });
  const add = spawnSync("git", ["add", "."], { cwd: root, stdio: "ignore", windowsHide: true });
  const commit = spawnSync("git", ["-c", "user.name=BBDB disposable", "-c", "user.email=bbdb-disposable@example.invalid", "commit", "--quiet", "-m", "disposable baseline"], { cwd: root, stdio: "ignore", windowsHide: true });
  if (init.status !== 0 || add.status !== 0 || commit.status !== 0) throw new Error("DISPOSABLE_GIT_BASELINE_FAILED");
  return { root, mapCache, controlDb, primaryDb, verifyScript, artifact };
}

function clean(value: Fixture, preserve: boolean): void {
  for (const path of preserve ? [] : [value.mapCache, value.root]) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    } catch (error) {
      console.error(JSON.stringify({ status: "CLEANUP_BLOCKED", path, reason: error instanceof Error ? error.message : String(error) }));
    }
  }
}

function protectedRoots(env: Record<string, string | undefined>): string[] {
  return [process.cwd(), env.BBDB_CODEBASE_ROOT, env.BLACKBIRD_CODEBASE_ROOT, env.BLACKBIRD_PROJECT_ROOT]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
}

function eventAudit(store: ReturnType<typeof openAiPanicStore>, project: string, planId: string): Record<string, unknown> {
  const listed = listExecutionEvents(store.db, { project, plan_id: planId, limit: 100 });
  const rows = Array.isArray(listed.results) ? listed.results as Array<Record<string, unknown>> : [];
  const types = [...new Set(rows.map((row) => typeof row.event_type === "string" ? row.event_type : "UNKNOWN"))];
  const required = ["AGENT_DISPATCH_REQUESTED", "AGENT_EXECUTION_STARTED", "AGENT_RESULT_RECEIVED", "TASK_VERIFIED", "TASK_INTEGRATED"];
  return { event_count: rows.length, event_types: types, required_events: required, required_events_present: required.every((type) => types.includes(type)) };
}

export type OpenCodeSmokeStatus = "PASS" | "BLOCKED" | "NOT_RUN" | "FAIL" | "UNKNOWN";

export function smokeExitCode(status: OpenCodeSmokeStatus): number {
  if (status === "PASS" || status === "NOT_RUN") return 0;
  if (status === "UNKNOWN") return 3;
  if (status.startsWith("BLOCKED")) return 2;
  return 4;
}

/** Execute one live run only when the caller explicitly opted in. */
export function runOpenCodeAiPanicSmoke(): OpenCodeSmokeStatus {
  const originalEnv = { ...process.env };
  const live = originalEnv.BLACKBIRD_OPENCODE_LIVE_SMOKE === "true";
  const fx = fixture();
  const project = `bbdb-opencode-smoke-${sha256Hex(fx.root).slice(0, 8)}`;
  const env: Record<string, string | undefined> = {
    ...originalEnv,
    BLACKBIRD_PROJECT: project,
    BLACKBIRD_OPENCODE_DISPATCH: live ? "true" : "false",
    BLACKBIRD_OPENCODE_PROJECT_ROOT: fx.root,
    BLACKBIRD_OPENCODE_ALLOWED_ROOTS: fx.root,
    BLACKBIRD_AI_PANIC_DB: fx.controlDb,
    BLACKBIRD_DB: fx.primaryDb,
    BLACKBIRD_OPENCODE_VERIFY_COMMAND: process.execPath,
    BLACKBIRD_OPENCODE_VERIFY_ARGS: JSON.stringify([fx.verifyScript]),
  };
  let store: ReturnType<typeof openAiPanicStore> | null = null;
  let preserve = true;
  let accepted = false;
  try {
    const config = openCodeDispatchConfigFromEnv(env);
    const readiness = checkOpenCodeReadiness({
      env,
      config,
      project,
      fixtureRoot: fx.root,
      controlDbPath: fx.controlDb,
      verificationCommand: config.verification?.command,
      primaryProjectRoots: protectedRoots(originalEnv),
      primaryDbPath: originalEnv.BLACKBIRD_DB ?? resolve("data/blackbird.db"),
      requiredTargetPath: LIVE_SMOKE_TARGET,
      requiredArtifactPath: LIVE_SMOKE_ARTIFACT,
    });
    if (!live) {
      emit({ status: "NOT_RUN", live_opt_in: false, readiness_status: readiness.status, readiness, fixture: fx.root, control_db: fx.controlDb, map_cache: fx.mapCache, fixture_preserved: true, reason: "BLACKBIRD_OPENCODE_LIVE_SMOKE is not true; no model session or prompt was created.", activation: "Set BLACKBIRD_OPENCODE_LIVE_SMOKE=true with explicit server, password environment, model, provider auth and permission-safe configuration." });
      return "NOT_RUN";
    }
    if (readiness.status !== "READY") {
      emit({ status: "BLOCKED", live_opt_in: true, readiness_status: readiness.status, readiness, fixture: fx.root, control_db: fx.controlDb, map_cache: fx.mapCache, fixture_preserved: true, reason: "Readiness did not pass; no model session was created." });
      return "BLOCKED";
    }
    const mapRefresh = refreshCodebaseMap(fx.root, { cacheDir: fx.mapCache, rebuild: true });
    const dispatcher = new OpenCodeDispatchAdapter(config, { env });
    // The preflight node is a local Code Base Map operation.  Keep it in the
    // same ledger, but do not classify its local claim as a host execution.
    store = openAiPanicStore({ path: fx.controlDb, env, cwd: fx.root });
    const analysis = analyzePrompt({
      prompt: "Create one deterministic text artifact in the isolated fixture and verify its exact contents.",
      project,
      deliverables: [`Create ${LIVE_SMOKE_ARTIFACT} with the exact expected smoke text.`],
      acceptance_criteria: ["The artifact contains the exact expected text.", "The configured verification command exits with code 0."],
      constraints: ["Only change files inside the isolated fixture and implementation task scope."],
      file_scope: [LIVE_SMOKE_ARTIFACT],
    });
    saveAnalysis(store, analysis);
    const plan = createPlan(store, { analysis_id: analysis.analysis_id, project, idempotency_key: `live-plan:${project}` });
    const tasks = plan.tasks as Array<Record<string, unknown>>;
    const preflightTask = tasks.find((task) => task.node_id === "preflight");
    const contextTask = tasks.find((task) => task.node_id === "context-enrichment");
    const implementation = tasks.find((task) => task.node_id === "implementation");
    if (preflightTask === undefined || contextTask === undefined || implementation === undefined) throw new Error("SMOKE_PLAN_TARGETS_MISSING");
    const preflightRole = getAgentProfile(String(preflightTask.owner_role));
    claimTask(store, { plan_id: String(plan.plan_id), task_id: String(preflightTask.task_id), agent_id: preflightRole.agent_id, prompt_hash: preflightRole.prompt_hash, idempotency_key: `live-preflight:${project}` }, project);
    submitResult(store, {
      plan_id: String(plan.plan_id), task_id: String(preflightTask.task_id), agent_id: preflightRole.agent_id,
      result: { summary: "Fixture and deterministic map preflight completed.", evidence: ["isolated fixture", "derived codebase map"], checks: ["fixture root is allow-listed", "target path is concrete"], changed_files: [], blockers: [] },
      checks: ["fixture root is allow-listed", "target path is concrete"], changed_files: [],
    }, project);
    const contextRole = getAgentProfile(String(contextTask.owner_role));
    claimTask(store, { plan_id: String(plan.plan_id), task_id: String(contextTask.task_id), agent_id: contextRole.agent_id, prompt_hash: contextRole.prompt_hash, idempotency_key: `live-context:${project}` }, project);
    submitResult(store, {
      plan_id: String(plan.plan_id), task_id: String(contextTask.task_id), agent_id: contextRole.agent_id,
      result: { summary: "Targeted Code Base Map refresh completed for the disposable fixture.", evidence: ["derived codebase map", `map status: ${mapRefresh.status}`, `indexed files: ${mapRefresh.files}`], checks: ["map refresh completed", "fixture remains isolated"], changed_files: [], blockers: mapRefresh.complete ? [] : ["map coverage is partial_or_unknown"] },
      checks: ["map refresh completed", "fixture remains isolated"], changed_files: [],
    }, project);
    store.close();
    store = openAiPanicStore({ path: fx.controlDb, env, cwd: fx.root, dispatcher });
    const current = getPlan(store, String(plan.plan_id), project);
    const implementationTask = (current.tasks as Array<Record<string, unknown>>).find((task) => task.node_id === "implementation");
    if (implementationTask === undefined || implementationTask.status !== "READY") throw new Error("SMOKE_IMPLEMENTATION_NOT_READY");
    const before = snapshot(fx.root);
    const dispatched = dispatchTask(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), idempotency_key: `live-dispatch:${project}`, root: fx.root, target_paths: [LIVE_SMOKE_TARGET], cache_dir: fx.mapCache }, project);
    const receipt = (dispatched.receipt ?? {}) as Record<string, unknown>;
    const outcome = receipt.execution_outcome;
    const sessionId = typeof receipt.session_id === "string" ? receipt.session_id : null;
    if (dispatched.state === "DISPATCH_BLOCKED") {
      emit({ status: "BLOCKED", live_opt_in: true, readiness, dispatch: { state: dispatched.state, reason: dispatched.blocked_reason ?? null } });
      return "BLOCKED";
    }
    if (outcome === "unknown" || receipt.execution_state === "UNKNOWN" || receipt.timed_out === true) {
      accepted = true;
      preserve = true;
      emit({ status: "UNKNOWN", live_opt_in: true, readiness, dispatch: { state: dispatched.state, session_id: sessionId, receipt_id: receipt.receipt_id ?? null, permissions_verified: receipt.permissions_verified === true, execution_outcome: outcome ?? "unknown", reason: receipt.reason ?? null }, fixture: fx.root, control_db: fx.controlDb, map_cache: fx.mapCache, fixture_preserved: true });
      return "UNKNOWN";
    }
    accepted = dispatched.real_execution === true;
    if (outcome !== "succeeded" || sessionId === null || receipt.receipt_id === undefined || receipt.permissions_verified !== true) {
      emit({ status: "FAIL", live_opt_in: true, readiness, dispatch: { state: dispatched.state, session_id: sessionId, receipt_id: receipt.receipt_id ?? null, permissions_verified: receipt.permissions_verified === true, execution_outcome: outcome ?? null, reason: receipt.reason ?? null }, fixture: fx.root, control_db: fx.controlDb, map_cache: fx.mapCache, fixture_preserved: true });
      return "FAIL";
    }
    const observed = diff(before, snapshot(fx.root));
    const hostPathsProvided = Array.isArray(receipt.changed_files);
    const hostObserved = hostPaths(fx.root, receipt.changed_files);
    const hostChangedCount = typeof receipt.changed_file_count === "number" && Number.isInteger(receipt.changed_file_count)
      ? receipt.changed_file_count
      : null;
    const hostPathsMatch = !hostPathsProvided || (hostObserved.length === observed.length && hostObserved.every((path, index) => path === observed[index]));
    if (observed.length !== 1 || observed[0] !== LIVE_SMOKE_ARTIFACT || hostChangedCount !== observed.length || !hostPathsMatch) {
      emit({ status: "FAIL", live_opt_in: true, readiness, dispatch: { state: dispatched.state, session_id: sessionId, receipt_id: receipt.receipt_id, execution_outcome: outcome, host_changed_file_count: hostChangedCount, host_changed_files: hostPathsProvided ? hostObserved : null, filesystem_changed_files: observed }, fixture: fx.root });
      return "FAIL";
    }
    const role = getAgentProfile(String(implementationTask.owner_role));
    claimTask(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash, idempotency_key: `live-claim:${project}` }, project);
    submitResult(store, {
      plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), agent_id: role.agent_id,
      result: { summary: "OpenCode created the deterministic fixture artifact.", evidence: [`opencode://session/${sessionId}`, "filesystem snapshot"], checks: ["host outcome is succeeded", "filesystem diff matches expected artifact"], changed_files: observed, blockers: [] },
      checks: ["host outcome is succeeded", "filesystem diff matches expected artifact"], changed_files: observed,
    }, project);
    const verification = verifyTask(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), idempotency_key: `live-verify:${project}` }, project);
    const integration = verification.state === "VERIFIED"
      ? integrateTask(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), idempotency_key: `live-integrate:${project}` }, project)
      : { state: "NOT_RUN", real_integration: false };
    const verificationReceipt = (verification.verification_receipt ?? {}) as Record<string, unknown>;
    const integrationReceipt = (integration.integration_receipt ?? {}) as Record<string, unknown>;
    const audit = eventAudit(store, project, String(plan.plan_id));
    const evidenceComplete = receipt.permissions_verified === true && verification.real_verification === true && integration.real_integration === true
      && verificationReceipt.exit_code === 0 && typeof verificationReceipt.verification_id === "string"
      && typeof integrationReceipt.integration_id === "string" && audit.required_events_present === true;
    const status: OpenCodeSmokeStatus = evidenceComplete && integration.state === "INTEGRATED" ? "PASS" : "FAIL";
    emit({
      status, live_opt_in: true, readiness, fixture: fx.root, control_db: fx.controlDb, map_cache: fx.mapCache,
      plan_id: plan.plan_id, task_id: implementationTask.task_id, revision: getPlan(store, String(plan.plan_id), project).revision,
      dispatch: { state: dispatched.state, session_id: sessionId, receipt_id: receipt.receipt_id, correlation_id: receipt.correlation_id ?? dispatched.dispatch_id, execution_outcome: outcome, permissions_verified: receipt.permissions_verified === true, result_ref: receipt.result_ref ?? null, changed_file_count: hostChangedCount, changed_files: hostPathsProvided ? hostObserved : null },
      execution: { filesystem_changed_files: observed, artifact_exists: existsSync(fx.artifact), artifact_exact: existsSync(fx.artifact) && readFileSync(fx.artifact, "utf8") === LIVE_SMOKE_EXPECTED },
      verification: { state: verification.state, real_verification: verification.real_verification === true, receipt: verificationReceipt },
      integration: { state: integration.state, real_integration: integration.real_integration === true, receipt: integrationReceipt },
      receipt_audit: audit,
      plan_finalization: { status: "NOT_RUN", reason: "A full plan PASS requires a separate independent-acceptance dispatch; this single smoke run does not issue a second model call." },
      cost: { status: "NOT_MEASURED", reason: "The OpenCode adapter did not expose provider billing or token usage." },
      fixture_preserved: status !== "PASS" || originalEnv.BLACKBIRD_OPENCODE_PRESERVE_FIXTURE === "true",
    });
    preserve = status !== "PASS" || originalEnv.BLACKBIRD_OPENCODE_PRESERVE_FIXTURE === "true";
    return status;
  } catch (error) {
    preserve = true;
    const status: OpenCodeSmokeStatus = accepted ? "FAIL" : "BLOCKED";
    const permissionBlocked = error instanceof Error && error.message.startsWith("OPENCODE_PERMISSIONS");
    emit({
      status,
      readiness_status: permissionBlocked ? "BLOCKED_PERMISSIONS" : undefined,
      reason: permissionBlocked ? "BLOCKED_PERMISSIONS" : error instanceof Error ? error.message : "LIVE_SMOKE_FAILED",
      fixture: fx.root,
      fixture_preserved: preserve,
    });
    return status;
  } finally {
    store?.close();
    clean(fx, preserve);
  }
}

