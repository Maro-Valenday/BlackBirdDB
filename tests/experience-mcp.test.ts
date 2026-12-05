import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { test } from "node:test";
import { portableBase } from "./support/portable.ts";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { getAgentProfile, openAiPanicStore, submitResult, claimTask, type AiPanicStore } from "../src/core/ai-panic.ts";
import { codebaseMapRootKey, currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { EXPERIENCE_EVALUATION_ALGORITHM_VERSION, EXPERIENCE_SPLIT_ALGORITHM, EXPERIENCE_SPLIT_SEED, experienceSplitForFingerprint } from "../src/core/evaluation.ts";
import { openExperienceStore, type ExperienceStore } from "../src/core/experience.ts";
import { readExperienceBrainRuntimeContext, recommendExperienceStrategy, recordExperienceBrainObservation } from "../src/core/experience-brain.ts";
import { recordEvent as recordAgentRunEvent, registerRun as registerAgentRun, updateRunLifecycle } from "../src/core/agent-runtime-registry.ts";
import { canonicalJson, sha256Hex } from "../src/core/text.ts";
import { createServer, type Server } from "../src/mcp/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

interface Harness {
  base: string;
  root: string;
  cache: string;
  primaryPath: string;
  experiencePath: string;
  aiPanicPath: string;
  previousMapDir: string | undefined;
  server: Server;
  experience: ExperienceStore;
  aiPanic: AiPanicStore;
  request(name: string, args: Record<string, unknown>): Record<string, unknown>;
  close(): void;
}

function harness(): Harness {
  const isolatedRoot = join(portableBase(), "verified-experience-loop-v1", "mcp-test-databases");
  mkdirSync(isolatedRoot, { recursive: true });
  const base = mkdtempSync(join(isolatedRoot, "case-"));
  const root = join(base, "project");
  const cache = join(base, "map-cache");
  const primaryPath = join(base, "primary.db");
  const experiencePath = join(base, "experience.db");
  const aiPanicPath = join(base, "ai-panic.db");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(cache, { recursive: true });
  const previousMapDir = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = cache;
  writeFileSync(join(root, "src", "auth.ts"), [
    "export function verifyUserKey(value: string): string {",
    "  return value.trim();",
    "}",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(root, "src", "auth.test.ts"), [
    'import { verifyUserKey } from "./auth.js";',
    'test("auth", () => verifyUserKey(" x ") === "x");',
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(root, "src", "target.ts"), [
    "export function verifyUserKey(value: string): string {",
    "  return value;",
    "}",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", devDependencies: { vitest: "1.0.0" } }), "utf8");
  assert.equal(refreshCodebaseMap(root, { cacheDir: cache, rebuild: true }).status, "PASS");
  const experience = openExperienceStore({ path: experiencePath, root });
  const aiPanic = openAiPanicStore({ path: aiPanicPath, env: { BLACKBIRD_DB: primaryPath }, cwd: root });
  const server = createServer({
    defaultProject: "mcp-experience-project",
    root,
    now: () => new Date("2026-10-20T00:00:00.000Z"),
    openStore: () => openMigratedStore({ path: primaryPath }),
    openExperienceStore: () => experience,
    openAiPanicStore: () => aiPanic,
    log: () => {},
  });
  server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }));
  server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
  let nextRequestId = 2;
  const request = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: nextRequestId++, method: "tools/call", params: { name, arguments: args } }));
    assert.ok(raw);
    const response = JSON.parse(raw) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean; content?: Array<{ text?: string }> } };
    assert.ok(response.result);
    if (response.result?.isError) {
      const text = response.result.content?.[0]?.text ?? "";
      return { isError: true, errorText: text };
    }
    return response.result.structuredContent ?? {};
  };
  return {
    base,
    root,
    cache,
    primaryPath,
    experiencePath,
    aiPanicPath,
    previousMapDir,
    server,
    experience,
    aiPanic,
    request,
    close(): void {
      server.close();
      if (aiPanic.isOpen()) aiPanic.close();
      if (experience.isOpen()) experience.close();
      if (previousMapDir === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
      else process.env.BBDB_CODEBASE_MAP_DIR = previousMapDir;
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test("MCP verify_task bridges registered verification into the observed Brain trace", () => {
  const h = harness();
  try {
    const analysis = h.request("ai_panic", {
      operation: "analyze_prompt", root: h.root, project: "mcp-experience-project",
      prompt: "Trace the source path and verify the fix with a focused test.",
    });
    const plan = h.request("ai_panic", {
      operation: "create_plan", project: "mcp-experience-project", analysis_id: String(analysis.analysis_id),
    });
    const planId = String(plan.plan_id);
    const readyTask = (plan.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
    assert.ok(readyTask);
    const taskId = String(readyTask.task_id);
    const profile = getAgentProfile(String(readyTask.owner_role));
    const investigationId = "mcp-bridge-investigation";
    const primary = openMigratedStore({ path: h.primaryPath });
    const recommendation = recommendExperienceStrategy({
      task: "Trace the source path and verify the fix with a focused test.",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task_id: taskId,
      plan_id: planId,
      investigation_id: investigationId,
      session_id: "mcp-bridge-session",
      turn_id: "mcp-bridge-turn",
      agent_id: profile.agent_id,
      currentRevision: "1",
      db: primary.db,
      policyDb: primary.db,
    }, h.experience);
    assert.equal(recommendation.status, "OK", JSON.stringify(recommendation));

    try {
      const observed = recordExperienceBrainObservation({
        task: "Trace the source path and verify the fix with a focused test.", project: "mcp-experience-project", root: h.root, scope: "PROJECT",
        task_id: taskId, plan_id: planId, investigation_id: investigationId, session_id: "mcp-bridge-session",
        turn_id: "mcp-bridge-turn", agent_id: profile.agent_id,
        recommendation_id: String(recommendation.recommendation_id), current_revision: "1", db: primary.db, policyDb: primary.db,
        actions: [
          { kind: "TOOL_USE", activity: "SOURCE_SEARCH", tool_use_id: "mcp-bridge-search", subject_ref: "src/auth.ts", agent_id: profile.agent_id, provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true, executor_id: profile.agent_id } },
          { kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: "mcp-bridge-read", subject_ref: "src/auth.ts", agent_id: profile.agent_id, provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true, executor_id: profile.agent_id } },
        ],
        provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true, executor_id: profile.agent_id },
      });
      assert.equal(observed.status, "RECORDED", JSON.stringify(observed));
    } finally { primary.close(); }

    h.aiPanic.dispatcher = {
      dispatch: (request) => {
        const profile = getAgentProfile(request.agent_id);
        claimTask(h.aiPanic, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, prompt_hash: profile.prompt_hash }, "mcp-experience-project");
        submitResult(h.aiPanic, {
          plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id,
          result: { summary: "registered MCP bridge result", evidence: ["focused test passed"], checks: ["focused test passed"], changed_files: [], blockers: [] }, checks: ["focused test passed"], changed_files: [],
        }, "mcp-experience-project");
        return { accepted: true, started: true, executor_id: "mcp-bridge-executor", receipt_id: "mcp-bridge-receipt" };
      },
      verify: (request) => ({ verified: true, verification_id: `mcp-bridge-verification:${request.result_hash.slice(0, 8)}` }),
    };
    const dispatched = h.request("ai_panic", { operation: "dispatch_task", project: "mcp-experience-project", plan_id: planId, task_id: taskId, agent_id: profile.agent_id });
    assert.equal(dispatched.state, "RESULT_CLAIMED", JSON.stringify(dispatched));
    const dispatchId = String((dispatched.execution as Record<string, unknown>).dispatch_id ?? "");
    assert.notEqual(dispatchId, "");
    const traceStore = openMigratedStore({ path: h.primaryPath });
    try {
      const linkedObservation = recordExperienceBrainObservation({
        task: "Trace the source path and verify the fix with a focused test.", project: "mcp-experience-project", root: h.root, scope: "PROJECT",
        task_id: taskId, plan_id: planId, investigation_id: investigationId, session_id: "mcp-bridge-session", turn_id: "mcp-bridge-turn",
        agent_id: profile.agent_id, recommendation_id: String(recommendation.recommendation_id), current_revision: "1",
        actions: [{
          kind: "REGISTERED_EXECUTION", activity: "SOURCE_READ", action_id: "mcp-bridge-dispatch-link",
          tool_use_id: "mcp-bridge-dispatch-link", execution_refs: [dispatchId], agent_id: profile.agent_id,
          provenance: { source: "registered_mechanism", event: "McpFixtureDispatch", trusted_interface: true, executor_id: profile.agent_id },
        }],
        provenance: { source: "registered_mechanism", event: "McpFixtureDispatch", trusted_interface: true, executor_id: profile.agent_id },
        db: traceStore.db, policyDb: traceStore.db,
      });
      assert.equal(linkedObservation.status, "RECORDED", JSON.stringify(linkedObservation));
    } finally { traceStore.close(); }
    const verified = h.request("ai_panic", { operation: "verify_task", project: "mcp-experience-project", plan_id: planId, task_id: taskId, agent_id: profile.agent_id });
    assert.equal(verified.state, "VERIFIED", JSON.stringify(verified));
    const bridge = verified.brain_evidence_bridge as Record<string, unknown>;
    assert.equal(bridge.status, "LINKED", JSON.stringify(verified));

    const outcomeDb = new DatabaseSync(h.primaryPath);
    try {
      const outcome = outcomeDb.prepare("SELECT strategy,accepted,applied,attribution_method,attribution_confidence,agent_id,recommended_strategy FROM experience_brain_outcomes WHERE project=? AND task_id=?").get("mcp-experience-project", taskId) as Record<string, unknown> | undefined;
      assert.ok(outcome, "verified MCP execution should create a Brain outcome");
      assert.equal(Number(outcome.accepted), 1);
      assert.ok(["EXPLICIT", "OBSERVED"].includes(String(outcome.attribution_method)));
      assert.ok(["HIGH", "MEDIUM"].includes(String(outcome.attribution_confidence)));
      assert.equal(outcome.agent_id, profile.agent_id);
      const trace = outcomeDb.prepare("SELECT agent_id,actual_strategy,recommended_strategy FROM experience_brain_decision_traces WHERE recommendation_id=?")
        .get(recommendation.recommendation_id) as Record<string, unknown> | undefined;
      assert.equal(trace?.agent_id, profile.agent_id);
      assert.equal(trace?.actual_strategy, outcome.strategy);
      assert.equal(outcome.recommended_strategy, recommendation.recommended_strategy);
      const evidence = h.aiPanic.db.prepare("SELECT actor_id FROM ai_panic_evidence WHERE project=? AND plan_id=? AND task_id=? AND event_type='TASK_VERIFIED'")
        .get("mcp-experience-project", planId, taskId) as { actor_id?: unknown } | undefined;
      assert.equal(evidence?.actor_id, profile.agent_id, "verified evidence actor must match the recommendation and observed trace actor");
      const before = Number((outcomeDb.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=? AND task_id=?").get("mcp-experience-project", taskId) as { n: number }).n);
      const repeated = h.request("ai_panic", { operation: "verify_task", project: "mcp-experience-project", plan_id: planId, task_id: taskId });
      assert.ok(["LINKED", "NOT_LINKED"].includes(String((repeated.brain_evidence_bridge as Record<string, unknown>).status)), JSON.stringify(repeated));
      const after = Number((outcomeDb.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=? AND task_id=?").get("mcp-experience-project", taskId) as { n: number }).n);
      assert.equal(after, before);
    } finally { outcomeDb.close(); }
  } finally { h.close(); }
});

test("MCP codebase_experience runs search, prepare, feedback, stats, and rejects cross-operation fields", () => {
  const h = harness();
  try {
    const searched = h.request("codebase_experience", {
      operation: "search",
      root: h.root,
      project: "mcp-experience-project",
      task: "resolve bearer auth user key",
      path: "src/auth.ts",
      symbol: "verifyUserKey",
    });
    assert.equal(searched.status, "OK", JSON.stringify(searched));
    const candidate = (searched.candidates as Array<Record<string, unknown>>)[0]!;
    assert.equal((candidate.source as Record<string, unknown>).path, "src/auth.ts");
    const precedentId = String(candidate.id);
    const before = readFileSync(join(h.root, "src", "target.ts"), "utf8");
    const prepared = h.request("codebase_experience", {
      operation: "prepare",
      root: h.root,
      project: "mcp-experience-project",
      id: precedentId,
      target_path: "src/target.ts",
      target_symbol: "verifyUserKey",
    });
    assert.equal(prepared.status, "READY_FOR_REVIEW");
    assert.equal((prepared.patch as Record<string, unknown>).automatic_application, false);
    assert.equal(readFileSync(join(h.root, "src", "target.ts"), "utf8"), before);
    const recommendationId = String(prepared.recommendation_id);

    const primary = new DatabaseSync(h.primaryPath);
    const beforeRows = Number((primary.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n);
    const feedback = h.request("codebase_experience", {
      operation: "feedback",
      project: "mcp-experience-project",
      recommendation_id: recommendationId,
      reaction: "ACCEPTED_UNCHANGED",
      outcome: "TESTS_PASS",
      evidence_level: "caller_reported",
      source_type: "test",
      source_ref: "mcp-fixture",
      evidence_kind: "test_run",
      evidence: "fixture assertion passed",
    });
    assert.equal(feedback.status, "RECORDED");
    assert.equal((feedback.evidence as Record<string, unknown>).proof_promoted, false);
    const afterRows = Number((primary.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n);
    assert.equal(afterRows, beforeRows);
    primary.close();

    const stats = h.request("codebase_experience", { operation: "stats" });
    assert.equal(stats.storage, "separate_sqlite");
    assert.equal(stats.feedback, 1);
    assert.equal(resolvePath(h.experiencePath).startsWith(resolvePath(h.root)), false);
    const invalid = h.request("codebase_experience", { operation: "search", root: h.root, project: "mcp-experience-project", task: "auth", id: precedentId });
    assert.equal(invalid.isError, true);
    assert.match(String(invalid.errorText), /EXPERIENCE_ARGUMENT_NOT_APPLICABLE/);
  } finally {
    h.close();
  }
});

test("MCP shutdown closes the separate experience handle", () => {
  const h = harness();
  h.request("codebase_experience", { operation: "stats" });
  assert.equal(h.experience.isOpen(), true);
  h.server.close();
  assert.equal(h.experience.isOpen(), false);
  if (h.aiPanic.isOpen()) h.aiPanic.close();
  if (h.previousMapDir === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
  else process.env.BBDB_CODEBASE_MAP_DIR = h.previousMapDir;
  rmSync(h.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("MCP Experience Brain recommendation and policy reuse codebase_experience storage", () => {
  const h = harness();
  try {
    const recommendation = h.request("codebase_experience", {
      operation: "brain_recommend",
      root: h.root,
      project: "mcp-experience-project",
      scope: "GLOBAL",
      task: "Inspect the YAML configuration settings",
      task_id: "mcp-brain-task",
      plan_id: "mcp-brain-plan",
      current_revision: "mcp-revision-1",
      max_chars: 1_200,
    });
    assert.equal(recommendation.operation, "recommend");
    assert.equal(recommendation.status, "OK");
    assert.equal(recommendation.scope, "GLOBAL");
    assert.equal(typeof recommendation.recommended_strategy, "string");
    assert.ok(String(recommendation.context).startsWith("[BBDB EXPERIENCE BRAIN]"));

    const ignored = h.request("codebase_experience", {
      operation: "brain_outcome",
      root: h.root,
      project: "mcp-experience-project",
      scope: "GLOBAL",
      task: "Inspect the YAML configuration settings",
      task_id: "mcp-brain-task",
      plan_id: "mcp-brain-plan",
      current_revision: "mcp-revision-1",
      recommendation_id: recommendation.recommendation_id,
      strategy: recommendation.recommended_strategy,
      outcome: "PASS",
      source_event_id: "caller-claim-only",
      evidence_ref: "not-registered",
      confirmed: true,
    });
    assert.equal(ignored.status, "IGNORED", String(ignored.errorText ?? ""));
    assert.equal(ignored.updated, false);

    const policy = h.request("codebase_experience", { operation: "brain_policy", root: h.root, project: "mcp-experience-project", scope: "GLOBAL" });
    assert.equal(policy.status, "OK");
    assert.equal(policy.scope, "GLOBAL");
    assert.equal(policy.project, "*");
    assert.equal(policy.policy_version, 0);

    const rollback = h.request("codebase_experience", { operation: "brain_rollback", root: h.root, project: "mcp-experience-project", scope: "GLOBAL", version: 1 });
    assert.equal(rollback.status, "NOT_FOUND");
    assert.equal(rollback.rolled_back, false);
    const invalidScope = h.request("codebase_experience", { operation: "brain_policy", root: h.root, project: "mcp-experience-project", scope: "WORKSPACE" });
    assert.equal(invalidScope.isError, true);
    assert.match(String(invalidScope.errorText), /ARG_INVALID/u);
    assert.equal(h.experience.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_policies'").get(), undefined);
    const primary = new DatabaseSync(h.primaryPath);
    try {
      assert.equal(primary.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_policies'").get() !== undefined, true);
    } finally { primary.close(); }
  } finally {
    h.close();
  }
});

test("Experience Brain recommendations expose bounded root-scoped runtime evidence without training from process completion", () => {
  const h = harness();
  try {
    const query = {
      operation: "brain_recommend",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task: "inspect source files and summarize current runtime evidence",
      task_id: "runtime-context-task",
      max_chars: 2_400,
    };
    const baseline = h.request("codebase_experience", query);
    assert.equal(baseline.status, "OK");
    assert.deepEqual(baseline.agent_runtime_context, {
      state: "OBSERVED",
      runs: [],
      events: [],
      outcome_attribution: "UNKNOWN",
      limitation: "No registry runs matched this project root; runtime evidence does not establish task outcomes.",
    });

    const primary = new DatabaseSync(h.primaryPath);
    let completedRunId = "";
    try {
      const completed = registerAgentRun(primary, {
        runtime: "Codex",
        workingDirectory: h.root,
        projectRoot: h.root,
        gitWorktree: h.root,
        sessionId: "runtime-context-session",
        status: "RUNNING",
        source: "TEST_HARNESS",
        confidence: 1,
      });
      completedRunId = completed.run_id;
      const unrelated = registerAgentRun(primary, {
        runtime: "OpenCode",
        workingDirectory: join(h.base, "other-project"),
        projectRoot: join(h.base, "other-project"),
        gitRoot: h.root,
        sessionId: "runtime-context-other-session",
        status: "RUNNING",
        source: "TEST_HARNESS",
        confidence: 1,
      });
      const privateRun = registerAgentRun(primary, {
        runtime: "Codex",
        workingDirectory: h.root,
        projectRoot: h.root,
        sessionId: "runtime-context-private-session",
        status: "RUNNING",
        source: "TEST_HARNESS",
        confidence: 1,
        visibility: "SESSION_PRIVATE",
      });
      recordAgentRunEvent(primary, {
        runId: completed.run_id,
        eventType: "FILE_MODIFIED",
        timestamp: "2026-11-17T10:50:00.000Z",
        source: "TEST_HARNESS",
        confidence: 1,
        toolName: "edit",
        filePath: "src/registry.ts",
        operation: "file edit",
        metadata: { prompt: "PRIVATE PROMPT", commandline: "PRIVATE COMMAND" },
        idempotencyKey: "runtime-context-file-event",
      });
      for (let index = 0; index < 45; index += 1) {
        recordAgentRunEvent(primary, {
          runId: completed.run_id,
          eventType: "TOOL_COMPLETED",
          timestamp: `2026-11-17T10:${String(index).padStart(2, "0")}:00.000Z`,
          source: "TEST_HARNESS",
          confidence: 1,
          toolName: "read",
          operation: "session.tool.success",
          idempotencyKey: `runtime-context-tool-${index}`,
        });
      }
      recordAgentRunEvent(primary, {
        runId: unrelated.run_id,
        eventType: "FILE_MODIFIED",
        source: "TEST_HARNESS",
        confidence: 1,
        toolName: "edit",
        filePath: "private/other.ts",
        idempotencyKey: "runtime-context-other-file-event",
      });
      recordAgentRunEvent(primary, {
        runId: privateRun.run_id,
        eventType: "FILE_MODIFIED",
        timestamp: "2026-11-17T10:56:00.000Z",
        source: "TEST_HARNESS",
        confidence: 1,
        toolName: "edit",
        filePath: "private/session.ts",
        idempotencyKey: "runtime-context-private-file-event",
      });
      updateRunLifecycle(primary, completed.run_id, {
        status: "COMPLETED",
        source: "SUPERVISOR",
        confidence: 1,
        timestamp: "2026-11-17T10:55:00.000Z",
        exitCode: 0,
        idempotencyKey: "runtime-context-completed",
      });
    } finally { primary.close(); }

    const observed = h.request("codebase_experience", query);
    assert.equal(observed.status, "OK");
    const runtime = observed.agent_runtime_context as Record<string, unknown>;
    assert.equal(runtime.state, "OBSERVED");
    assert.equal(runtime.outcome_attribution, "UNKNOWN");
    assert.ok((runtime.runs as Array<Record<string, unknown>>).some((run) => run.run_id === completedRunId && run.status === "COMPLETED" && run.exit_code === 0));
    assert.equal((runtime.runs as Array<Record<string, unknown>>).length, 1, "other project roots are excluded");
    assert.equal((runtime.events as Array<Record<string, unknown>>).length, 40, "recent activity is bounded");
    assert.ok((runtime.events as Array<Record<string, unknown>>).some((event) => event.event_type === "FILE_MODIFIED" && event.file_path === "src/registry.ts"));
    assert.doesNotMatch(JSON.stringify(runtime), /PRIVATE PROMPT|PRIVATE COMMAND|metadata_json/u);
    assert.doesNotMatch(JSON.stringify(runtime), /runtime-context-private-session|private\/session\.ts/u);
    assert.match(String(observed.context), /Observed agent runtime: Codex COMPLETED/u);
    assert.match(String(observed.context), /src\/registry\.ts/u);

    const queryDb = new DatabaseSync(h.primaryPath);
    try {
      const missingRoot = recommendExperienceStrategy({ task: "inspect runtime", project: "mcp-experience-project", db: queryDb });
      assert.equal(missingRoot.agent_runtime_context.state, "UNKNOWN");
      assert.equal(missingRoot.agent_runtime_context.runs.length, 0);
      const wrongRoot = recommendExperienceStrategy({ task: "inspect runtime", project: "mcp-experience-project", root: join(h.base, "other-query-root"), db: queryDb });
      assert.equal(wrongRoot.agent_runtime_context.state, "OBSERVED");
      assert.equal(wrongRoot.agent_runtime_context.runs.length, 0);
      const untrustedPrivateSession = recommendExperienceStrategy({
        task: "inspect a claimed private runtime",
        project: "mcp-experience-project",
        root: h.root,
        session_id: "runtime-context-private-session",
        db: queryDb,
      });
      assert.equal(untrustedPrivateSession.agent_runtime_context.runs.some((run) => run.session_id === "runtime-context-private-session"), false);
      const ownPrivateSession = recommendExperienceStrategy({
        task: "inspect my private runtime",
        project: "mcp-experience-project",
        root: h.root,
        trustedRuntimeSessionId: "runtime-context-private-session",
        db: queryDb,
      });
      assert.ok(ownPrivateSession.agent_runtime_context.runs.some((run) => run.session_id === "runtime-context-private-session"));
      assert.ok(ownPrivateSession.agent_runtime_context.events.some((event) => event.file_path === "private/session.ts"));
    } finally { queryDb.close(); }

    const policyDb = new DatabaseSync(h.primaryPath);
    try {
      assert.equal(Number((policyDb.prepare("SELECT COUNT(*) AS count FROM experience_brain_outcomes").get() as { count: number }).count), 0);
      assert.equal(Number((policyDb.prepare("SELECT COUNT(*) AS count FROM experience_brain_policies WHERE scope='PROJECT' AND project=?").get("mcp-experience-project") as { count: number }).count), 0);
    } finally { policyDb.close(); }
  } finally {
    h.close();
  }
});

test("Experience Brain runtime context stays UNKNOWN when the registry schema is unavailable", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const context = readExperienceBrainRuntimeContext(db, "C:\\work\\project");
    assert.equal(context.state, "UNKNOWN");
    assert.deepEqual(context.runs, []);
    assert.deepEqual(context.events, []);
  } finally { db.close(); }
});

test("MCP brain_observe cannot promote caller strategy or trusted provenance claims", () => {
  const h = harness();
  try {
    const recommendation = h.request("codebase_experience", {
      operation: "brain_recommend",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task: "inspect a source call path",
      task_id: "mcp-untrusted-task",
      investigation_id: "mcp-untrusted-investigation",
      current_revision: "mcp-untrusted-revision",
    });
    assert.equal(recommendation.status, "OK", JSON.stringify(recommendation));
    const observed = h.request("codebase_experience", {
      operation: "brain_observe",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task: "inspect a source call path",
      task_id: "mcp-untrusted-task",
      investigation_id: "mcp-untrusted-investigation",
      current_revision: "mcp-untrusted-revision",
      recommendation_id: recommendation.recommendation_id,
      actual_strategy: "CODE_TRACE",
      provenance: { trusted_interface: true, source: "codex-hook", event: "PostToolUse" },
      actions: [
        { kind: "MANUAL_NOTE", tool_use_id: "mcp-untrusted-action-1", strategy: "CODE_TRACE", provenance: { trusted_interface: true, source: "codex-hook", event: "PostToolUse" } },
        { kind: "MANUAL_NOTE", tool_use_id: "mcp-untrusted-action-2", actual_strategy: "CODE_TRACE" },
      ],
    });
    assert.equal(observed.status, "RECORDED", JSON.stringify(observed));
    const policy = h.request("codebase_experience", { operation: "brain_policy", root: h.root, project: "mcp-experience-project", scope: "PROJECT" });
    const traces = policy.decision_traces as Array<Record<string, unknown>>;
    const trace = traces.find((item) => item.recommendation_id === recommendation.recommendation_id);
    assert.ok(trace, "the recommendation trace should be inspectable");
    assert.equal(trace?.actual_strategy, null);
    assert.equal(trace?.attribution_method, "UNKNOWN");
    assert.equal(trace?.attribution_confidence, "UNKNOWN");
    const provenance = JSON.parse(String(trace?.provenance_json ?? "{}")) as Record<string, unknown>;
    assert.equal(provenance.source, "mcp-caller");
    assert.equal(provenance.event, "brain_observe");
    assert.equal((provenance.claims as Record<string, unknown>)?.trusted_interface, true, "claims remain diagnostic data, not trusted provenance");
  } finally {
    h.close();
  }
});

test("MCP brain_observe cannot turn fabricated activities into observed attribution", () => {
  const h = harness();
  try {
    const recommendation = h.request("codebase_experience", {
      operation: "brain_recommend",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task: "inspect a source call path",
      task_id: "mcp-untrusted-activity-task",
      investigation_id: "mcp-untrusted-activity-investigation",
      current_revision: "mcp-untrusted-activity-revision",
    });
    assert.equal(recommendation.status, "OK", JSON.stringify(recommendation));
    const observed = h.request("codebase_experience", {
      operation: "brain_observe",
      root: h.root,
      project: "mcp-experience-project",
      scope: "PROJECT",
      task: "inspect a source call path",
      task_id: "mcp-untrusted-activity-task",
      investigation_id: "mcp-untrusted-activity-investigation",
      current_revision: "mcp-untrusted-activity-revision",
      recommendation_id: recommendation.recommendation_id,
      actions: [
        { kind: "TOOL_USE", activity: "SOURCE_SEARCH", tool_use_id: "fabricated-activity-1" },
        { kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: "fabricated-activity-2" },
      ],
    });
    assert.equal(observed.status, "RECORDED", JSON.stringify(observed));
    const policy = h.request("codebase_experience", { operation: "brain_policy", root: h.root, project: "mcp-experience-project", scope: "PROJECT" });
    const traces = policy.decision_traces as Array<Record<string, unknown>>;
    const trace = traces.find((item) => item.recommendation_id === recommendation.recommendation_id);
    assert.ok(trace, "the recommendation trace should be inspectable");
    assert.equal(trace?.actual_strategy, null);
    assert.equal(trace?.attribution_method, "UNKNOWN");
    assert.equal(trace?.attribution_confidence, "UNKNOWN");
  } finally {
    h.close();
  }
});

test("MCP skill retrieval returns only fresh verified procedures through codebase_experience search", () => {
  const h = harness();
  try {
    const stats = h.request("codebase_experience", { operation: "skill_stats", project: "mcp-experience-project" });
    assert.equal(stats.schema_version, 1);
    const identity = currentCodebaseMapIdentity(h.root);
    const insert = h.experience.db.prepare(`INSERT INTO experience_skill_procedures(
      skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
      expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
      build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at
    ) VALUES(?,1,?,?,'ATOMIC',?,? ,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?)`);
    const now = "2026-10-20T00:00:00.000Z";
    const verifiedAt75DaysAgo = new Date(Date.parse(now) - 75 * 24 * 60 * 60 * 1000).toISOString();
    const global = ["Project and root scope must match exactly.", "The Codebase Map must be current and match the recorded map revision.", "The task must match every trigger token."];
    const seed = (id: string, status: string, mapRevision: string, verifiedAt = now): void => insert.run(
      id, "mcp-experience-project", codebaseMapRootKey(h.root), "bearer auth", status, JSON.stringify(["auth", "bearer"]), JSON.stringify(global),
      JSON.stringify([{ action: "inspect", tool: "fixture.reader", command_hash: null, position: 0 }]), JSON.stringify(["verification passes"]),
      JSON.stringify(["stop if scope differs"]), JSON.stringify(["test passes"]), JSON.stringify([]), JSON.stringify(["evidence_fixture"]),
      JSON.stringify(["build-task"]), JSON.stringify(["build-fingerprint"]), mapRevision, JSON.stringify({ independent_build_tasks: 2 }), verifiedAt, now, now,
    );
    seed(`skill_${"d".repeat(24)}`, "VERIFIED", identity.revision);
    seed(`skill_${"e".repeat(24)}`, "CANDIDATE", identity.revision);
    seed(`skill_${"f".repeat(24)}`, "VERIFIED", "stale-map-revision");
    seed(`skill_${"g".repeat(24)}`, "VERIFIED", identity.revision, verifiedAt75DaysAgo);
    const heldOutFingerprint = (seedValue: string): string => {
      for (let index = 0; index < 10000; index += 1) {
        const fingerprint = sha256Hex(`${seedValue}-${index}`);
        if (experienceSplitForFingerprint(fingerprint) === "held_out") return fingerprint;
      }
      throw new Error("could not derive a held-out MCP fixture fingerprint");
    };
    const heldOutCases = [0, 1, 2].map((index) => ({ index, fingerprint: heldOutFingerprint(`mcp-${index}-`) }));
    const reportCases = heldOutCases.map(({ index, fingerprint }) => ({
      id: `mcp-case-${index}`, task_id: `mcp-task-${index}`, independence_key: fingerprint, plan_id: `mcp-plan-${index}`, run_id: `mcp-run-${index}`,
      analysis_id: `mcp-analysis-${index}`, logical_task_key: `mcp-logical-${index}`, task_fingerprint: fingerprint, split: "held_out",
      scope: { project: "mcp-experience-project", root_key: codebaseMapRootKey(h.root) }, task_class: [], success_criteria: [],
      recommendation: { offered: true, source: "evaluation_only" }, actions: { expected: [], observed: [], match: true }, outcome: "PASS",
      objective_evidence: true, provenance_complete: true, eligible: true, evidence_refs: [`evidence_seed_${index}`], source: "registered", limitations: [],
    }));
    const reportHash = (cases: typeof reportCases): string => {
      const identity = cases.map((item) => ({
        id: item.id, task_id: item.task_id, plan_id: item.plan_id, run_id: item.run_id, analysis_id: item.analysis_id, independence_key: item.independence_key,
        logical_task_key: item.logical_task_key, task_fingerprint: item.task_fingerprint, split: item.split, project: item.scope.project, root_key: item.scope.root_key,
        task_class: item.task_class, success_criteria: item.success_criteria, limitations: item.limitations, evidence_refs: [...item.evidence_refs].sort(),
        recommendation_source: item.recommendation.source, source: item.source,
      })).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
      return sha256Hex(canonicalJson({ algorithm: EXPERIENCE_EVALUATION_ALGORITHM_VERSION, split_algorithm: EXPERIENCE_SPLIT_ALGORITHM, split_seed: EXPERIENCE_SPLIT_SEED, cases: identity }));
    };
    const reportCorpusSha256 = reportHash(reportCases);
    const validReport = JSON.stringify({
      status: "PASS", promotion_eligible: true, corpus_kind: "real_world", held_out: true, corpus_id: "mcp-valid-corpus", corpus_sha256: reportCorpusSha256,
      evaluation_algorithm_version: EXPERIENCE_EVALUATION_ALGORITHM_VERSION,
      split_algorithm: EXPERIENCE_SPLIT_ALGORITHM, split_seed: EXPERIENCE_SPLIT_SEED,
      metrics: { eligible_episodes: 3, independent_task_ids: 3, independent_task_bundles: 3, held_out_cases: 3, recommended_held_out_cases: 3, held_out_precision: 1, inapplicable_recommendation_rate: 0, stale_recommendation_rate: 0, wrong_scope_rate: 0, failed_verified_cases: 0, unverified_success_claims: 0, incomplete_held_out_cases: 0, unproven_recommendations: 0 },
      thresholds: { minimum_held_out_cases: 3, minimum_recommended_held_out_cases: 3, minimum_held_out_precision: 1, maximum_inapplicable_rate: 0, maximum_stale_rate: 0, maximum_wrong_scope_rate: 0 },
      splits: { build: 1, tuning: 0, held_out: 3, leakage: [] },
      cases: reportCases,
    });
    const updateReport = h.experience.db.prepare("UPDATE experience_skill_procedures SET evaluation_json=? WHERE skill_id=? AND status='VERIFIED'");
    updateReport.run(validReport, `skill_${"d".repeat(24)}`);
    updateReport.run(validReport, `skill_${"g".repeat(24)}`);
    const evidence = h.experience.db.prepare(`INSERT INTO experience_skill_evidence(
      skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at
    ) VALUES(?,1,?,'HELD_OUT',?,?,?,?,?,?,'PASS',?,?)`);
    for (const id of [`skill_${"d".repeat(24)}`, `skill_${"g".repeat(24)}`]) {
      for (const { index, fingerprint } of heldOutCases) evidence.run(
        id, `evidence_seed_${index}`, "mcp-experience-project", codebaseMapRootKey(h.root), `mcp-plan-${index}`, `mcp-task-${index}`, `mcp-run-${index}`, fingerprint,
        JSON.stringify({ source_ref: `evidence_seed_${index}`, evidence_level: "independently_observed", analysis_id: `mcp-analysis-${index}`, logical_task_key: `mcp-logical-${index}` }), now,
      );
    }
    const buildEvidence = h.experience.db.prepare(`INSERT INTO experience_skill_evidence(
      skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at
    ) VALUES(?,1,?,'BUILD',?,?,?,?,?,?,'PASS',?,?)`);
    for (const id of [`skill_${"d".repeat(24)}`, `skill_${"g".repeat(24)}`]) buildEvidence.run(
      id, `evidence_fixture_${id.slice(-1)}`, "mcp-experience-project", codebaseMapRootKey(h.root), `build-plan-${id.slice(-1)}`, "build-task", `build-run-${id.slice(-1)}`, sha256Hex(`build-${id}`),
      JSON.stringify({ source_ref: "evidence_fixture", evidence_level: "independently_observed", analysis_id: `build-analysis-${id.slice(-1)}`, logical_task_key: `build-logical-${id.slice(-1)}` }), now,
    );

    const searched = h.request("codebase_experience", {
      operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware", max_skill_verification_age_days: 30,
    });
    const packageResult = searched.verified_skills as Record<string, unknown>;
    assert.equal(packageResult.status, "OK");
    const results = packageResult.results as Array<Record<string, unknown>>;
    assert.deepEqual(results.map((item) => item.skill_id), [`skill_${"d".repeat(24)}`]);
    assert.equal((results[0]?.advisory_only), true);
    assert.equal((packageResult.suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"f".repeat(24)}`), true);
    assert.equal((packageResult.suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"g".repeat(24)}` && item.reason === "stale_verification"), true);

    const malformedThreshold = JSON.parse(validReport) as Record<string, unknown>;
    malformedThreshold.thresholds = { ...(malformedThreshold.thresholds as Record<string, unknown>), minimum_held_out_cases: "3" };
    updateReport.run(JSON.stringify(malformedThreshold), `skill_${"d".repeat(24)}`);
    const thresholdSearch = h.request("codebase_experience", { operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware" });
    assert.ok((thresholdSearch.verified_skills as Record<string, unknown>).suppressed instanceof Array);
    assert.ok(((thresholdSearch.verified_skills as Record<string, unknown>).suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"d".repeat(24)}` && item.reason === "evaluation_metrics_do_not_satisfy_promotion"));
    const malformedSource = JSON.parse(validReport) as Record<string, unknown>;
    const malformedCases = (malformedSource.cases as Array<Record<string, unknown>>).map((item) => ({ ...item, recommendation: { ...(item.recommendation as Record<string, unknown>) } }));
    (malformedCases[0]!.recommendation as Record<string, unknown>).source = "caller_reported";
    malformedSource.cases = malformedCases;
    malformedSource.corpus_sha256 = reportHash(malformedCases as typeof reportCases);
    updateReport.run(JSON.stringify(malformedSource), `skill_${"d".repeat(24)}`);
    const sourceSearch = h.request("codebase_experience", { operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware" });
    assert.ok(((sourceSearch.verified_skills as Record<string, unknown>).suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"d".repeat(24)}` && item.reason === "evaluation_corpus_identity_missing"));
    const malformedHash = JSON.parse(validReport) as Record<string, unknown>;
    malformedHash.corpus_sha256 = "b".repeat(64);
    updateReport.run(JSON.stringify(malformedHash), `skill_${"d".repeat(24)}`);
    const hashSearch = h.request("codebase_experience", { operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware" });
    assert.ok(((hashSearch.verified_skills as Record<string, unknown>).suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"d".repeat(24)}` && item.reason === "evaluation_corpus_hash_mismatch"));
    updateReport.run(validReport, `skill_${"d".repeat(24)}`);

    const extendedWindow = h.request("codebase_experience", {
      operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware", max_skill_verification_age_days: 90,
    });
    const extendedSkills = extendedWindow.verified_skills as Record<string, unknown>;
    assert.equal((extendedSkills.results as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"g".repeat(24)}`), true);
    assert.equal(h.request("codebase_experience", {
      operation: "search", root: h.root, project: "mcp-experience-project", task: "bearer auth middleware", max_skill_verification_age_days: 91,
    }).isError, true);

    const defaultAnalysis = h.request("ai_panic", {
      operation: "analyze_prompt", root: h.root, project: "mcp-experience-project", prompt: "resolve bearer auth middleware",
    });
    const defaultAnalysisBody = defaultAnalysis.analysis as Record<string, unknown>;
    const defaultContext = defaultAnalysisBody.context_sources as Record<string, unknown>;
    const defaultExperience = defaultContext.experience as Record<string, unknown>;
    const defaultSearch = defaultExperience.search as Record<string, unknown>;
    assert.equal(Object.hasOwn(defaultSearch, "verified_skills"), false);

    const optedInAnalysis = h.request("ai_panic", {
      operation: "analyze_prompt", root: h.root, project: "mcp-experience-project", prompt: "resolve bearer auth middleware",
      include_verified_skills: true,
    });
    const optedInBody = optedInAnalysis.analysis as Record<string, unknown>;
    const optedInContext = optedInBody.context_sources as Record<string, unknown>;
    const optedInExperience = optedInContext.experience as Record<string, unknown>;
    const optedInSearch = optedInExperience.search as Record<string, unknown>;
    const optedInSkills = optedInSearch.verified_skills as Record<string, unknown>;
    assert.equal(optedInSkills.status, "OK");
    assert.equal((optedInSkills.results as Array<Record<string, unknown>>).some((item) => item.skill_id === `skill_${"d".repeat(24)}`), true);
  } finally { h.close(); }
});

test("MCP rejects experience calls after shutdown without reopening the handle", () => {
  const h = harness();
  try {
    h.request("codebase_experience", { operation: "stats" });
    h.server.close();
    const raw = h.server.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codebase_experience", arguments: { operation: "stats" } },
    }));
    assert.ok(raw);
    const response = JSON.parse(raw) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(response.result?.isError, true);
    assert.match(response.result?.content?.[0]?.text ?? "", /STORE_CLOSED/);
  } finally {
    h.close();
  }
});

test("MCP revalidates the experience database when the indexed root changes", () => {
  const isolatedRoot = join(portableBase(), "verified-experience-loop-v1", "mcp-test-databases");
  mkdirSync(isolatedRoot, { recursive: true });
  const base = mkdtempSync(join(isolatedRoot, "root-switch-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const openedRoots: string[] = [];
  let server: Server | null = null;
  try {
    server = createServer({
      defaultProject: "root-switch-project",
      openStore: () => openMigratedStore({ path: join(base, "primary.db") }),
      openExperienceStore: (requestedRoot?: string) => {
        openedRoots.push(requestedRoot ?? "<none>");
        // The first call deliberately opens inside the project without a root
        // context. The second call must re-run the physical containment check.
        return openExperienceStore({ path: join(root, "experience.sqlite"), root: requestedRoot });
      },
      log: () => {},
    });
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }));
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
    const call = (id: number, args: Record<string, unknown>): Record<string, unknown> => {
      const raw = server!.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "codebase_experience", arguments: args } }));
      assert.ok(raw);
      const response = JSON.parse(raw) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean; content?: Array<{ text?: string }> } };
      assert.ok(response.result);
      if (response.result?.isError) return { isError: true, errorText: response.result.content?.[0]?.text ?? "" };
      return response.result.structuredContent ?? {};
    };

    assert.equal(call(2, { operation: "stats" }).storage, "separate_sqlite");
    const refused = call(3, { operation: "get", root, project: "root-switch-project", id: "missing" });
    assert.equal(refused.isError, true);
    assert.match(String(refused.errorText), /EXPERIENCE_DB_IN_PROJECT/);
    assert.deepEqual(openedRoots, ["<none>", root]);
  } finally {
    server?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
