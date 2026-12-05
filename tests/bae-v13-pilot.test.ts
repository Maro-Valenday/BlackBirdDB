import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { boundedScopedSearchData, buildSelfEvolutionResearchGoal, capabilityFactory, childPermissionRoot, classifySelfEvolutionStatus, createInvestigationRuntimeOptions, createSelfEvolutionCandidateRuntime, createSelfEvolutionResearchRuntime, createSelfEvolutionWorkspaceRoots, hypothesisRecords, productionFingerprint, requireCodexPilotProvider, runTaskWithProviderRecovery, selfEvolutionResearchCoverage, summarizeCapabilityCloudInference, validateNewReportPaths, validateSelfEvolutionCandidate, validateSelfEvolutionNoChange, writePilotReportExclusive } from "../scripts/bae-v13-pilot.ts";
import { createBaeV151ArtifactDirectories } from "../scripts/bae-v15-artifacts.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function runRecovery(tempRoot: string, artifactRoot: string): Record<string, unknown> {
  const diagnosticExtras = [process.env.BBDB_DIAGNOSTIC_EXTRA_ROOTS, artifactRoot]
    .filter((value): value is string => value !== undefined && value.trim() !== "")
    .join(";");
  let harnessContext = process.env.BBDB_TEST_HARNESS_CONTEXT;
  if (harnessContext !== undefined) {
    const parsed = JSON.parse(harnessContext) as { allowedRoots?: unknown };
    if (Array.isArray(parsed.allowedRoots)) {
      parsed.allowedRoots = [...parsed.allowedRoots.filter((root): root is string => typeof root === "string"), artifactRoot];
      harnessContext = JSON.stringify(parsed);
    }
  }
  const env = {
    ...process.env,
    TEMP: tempRoot,
    TMP: tempRoot,
    BLACKBIRD_BAE_V15_ARTIFACT_ROOT: artifactRoot,
    BBDB_DIAGNOSTIC_EXTRA_ROOTS: diagnosticExtras,
    BBDB_TEST_HARNESS_CONTEXT: harnessContext,
  };
  delete env.BLACKBIRD_BAE_V13_REPORT_PATH;
  const result = spawnSync(process.execPath, ["scripts/bae-v13-pilot.ts", "--only", "recovery"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

test("default V1.3 report output remains repeatable after a previous run", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-report-repeat-"));
  const artifacts = createBaeV151ArtifactDirectories(REPO_ROOT, `test-recovery-${randomUUID()}`);
  try {
    const first = runRecovery(tempRoot, artifacts.root);
    const second = runRecovery(tempRoot, artifacts.root);
    assert.notEqual(first.report_path, second.report_path);
    assert.notEqual(first.report_archive_path, second.report_archive_path);
    assert.equal(first.scope, "PARTIAL");
    assert.equal(second.scope, "PARTIAL");
    assert.equal(first.status, "PASS");
    assert.equal(second.status, "PASS");
    assert.equal(first.selected_experiment_status, "PASS");
    assert.equal(second.selected_experiment_status, "PASS");
    assert.equal((first.experiments as Record<string, Record<string, unknown>>).recovery.status, "PASS");
    assert.equal((second.experiments as Record<string, Record<string, unknown>>).recovery.status, "PASS");
    assert.match(readFileSync(String(first.report_path), "utf8"), /"status": "PASS"/u);
    assert.match(readFileSync(String(second.report_path), "utf8"), /"status": "PASS"/u);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(artifacts.root, { recursive: true, force: true });
  }
});

test("checkpoint recovery resumes a WAITING task within bounded retries", async () => {
  const calls: string[] = [];
  let runCount = 0;
  const task = { status: "WAITING", nextStep: "RESUME_CHECKPOINT", lastError: "task deadline reached after tool checkpoint", cancelRequested: false, modelCalls: 1, maxModelCalls: 2 };
  const runtime = {
    runTask: async () => { runCount += 1; calls.push("run"); return runCount === 1 ? { outcome: "BLOCKED", task, steps: [] } : { outcome: "COMPLETED", task: { ...task, status: "COMPLETED" }, steps: [] }; },
    getTask: () => task,
    store: { steps: () => [{ status: "PLANNED", toolResult: null }], setTask: (_id: string, patch: Record<string, unknown>) => { calls.push(String(patch.nextStep)); Object.assign(task, patch); return task; } },
  } as never;
  const result = await runTaskWithProviderRecovery(runtime, "checkpoint-task");
  assert.equal(result.summary.outcome, "COMPLETED");
  assert.equal(result.checkpointRecoveryAttempts, 1);
  assert.deepEqual(calls, ["run", "CHECKPOINT_RESUME", "run"]);
});

test("RESUME_AFTER_FAILURE is treated as one bounded checkpoint recovery", async () => {
  const calls: string[] = [];
  let runCount = 0;
  const task = { status: "WAITING", nextStep: "RESUME_AFTER_FAILURE", lastError: "provider timeout with resumable progress", cancelRequested: false, modelCalls: 1, maxModelCalls: 2 };
  const runtime = {
    runTask: async () => { runCount += 1; calls.push("run"); return runCount === 1 ? { outcome: "BLOCKED", task, steps: [] } : { outcome: "COMPLETED", task: { ...task, status: "COMPLETED" }, steps: [] }; },
    getTask: () => task,
    store: { steps: () => [{ status: "EXECUTED", toolResult: { status: "SUCCESS" } }], setTask: (_id: string, patch: Record<string, unknown>) => { calls.push(String(patch.nextStep)); Object.assign(task, patch); return task; } },
  } as never;
  const result = await runTaskWithProviderRecovery(runtime, "failure-checkpoint-task");
  assert.equal(result.summary.outcome, "COMPLETED");
  assert.equal(result.checkpointRecoveryAttempts, 1);
  assert.deepEqual(calls, ["run", "CHECKPOINT_RESUME", "run"]);
});

test("capability report preserves partial real-cloud inference evidence", () => {
  assert.deepEqual(summarizeCapabilityCloudInference(3, 0), {
    real_cloud_inference: true,
    real_cloud_inference_by_task: { build: true, reuse: false },
    all_required_tasks_real_cloud_inference: false,
  });
  assert.deepEqual(summarizeCapabilityCloudInference(0, 0), {
    real_cloud_inference: false,
    real_cloud_inference_by_task: { build: false, reuse: false },
    all_required_tasks_real_cloud_inference: false,
  });
  assert.equal(summarizeCapabilityCloudInference(2, 1).all_required_tasks_real_cloud_inference, true);
});

test("isolated child permission roots use one canonical Windows spelling", () => {
  const source = "C:\\Temp\\BAE-Lab\\Workspace";
  const canonical = childPermissionRoot(source);
  assert.equal(canonical, process.platform === "win32" ? source.toLowerCase() : source);
});

test("BAE V1.5.1 pilot requires an explicit Codex provider without fallback", () => {
  assert.equal(requireCodexPilotProvider(["--only", "self-evolution", "--provider", "codex"], "self-evolution"), "codex");
  assert.equal(requireCodexPilotProvider([], "recovery"), "NOT_USED_SYNTHETIC");
  assert.throws(() => requireCodexPilotProvider(["--only", "self-evolution"], "self-evolution"), /requires exactly --provider codex/u);
  assert.throws(() => requireCodexPilotProvider(["--provider", "local"], "self-evolution"), /requires exactly --provider codex/u);
  assert.throws(() => requireCodexPilotProvider(["--provider", "codex", "--provider", "local"], "self-evolution"), /requires exactly --provider codex/u);
});

test("read-only investigation keeps the repository root and omits an isolated lab root", () => {
  const options = createInvestigationRuntimeOptions("C:\\checkout", "C:\\artifacts\\investigation.sqlite");
  assert.equal(options.root, "C:\\checkout");
  assert.equal(options.mode, "observe");
  assert.equal("labRoot" in options, false);
  assert.equal(options.project, "BAE-V13-INVESTIGATION");
});

test("self-evolution prompt binds the final typed decision and cross-component search evidence", () => {
  const goal = buildSelfEvolutionResearchGoal({
    requiredSourceFiles: ["src/core/autonomous-engineer.ts", "src/core/bae-codex-provider.ts"],
    baselineTests: ["tests/autonomous-engineer.test.ts"],
    targets: { "src/core/bae-codex-provider.ts": { testFile: "tests/bae-v12-provider.test.ts", heldOutTestFile: "tests/bae-runtime-lock.test.ts" } },
  });
  assert.match(goal, /exactly two successful bae\.search_code calls with distinct queries/u);
  assert.match(goal, /exactly one successful bae\.search_tests call/u);
  assert.match(goal, /Read each connected core file once/u);
  assert.match(goal, /exactly one bae\.run_tests call/u);
  assert.match(goal, /matches in two or more source files/u);
  assert.match(goal, /final COMPLETE decision's hypotheses array/u);
  assert.match(goal, /type:"no_change_json"/u);
  assert.match(goal, /type:"candidate_json"/u);
  assert.match(goal, /consecutive exact chunks of at most 500 characters/u);
  assert.match(goal, /prose rationale alone does not satisfy the result contract/u);
});

test("self-evolution joins bounded hypothesis fragments into one typed JSON decision", () => {
  const decision = {
    type: "no_change_json",
    reason: "No behavior defect was demonstrated by the available source and test evidence. ".repeat(7),
    evidence_refs: ["source:src/core/autonomous-engineer.ts", "source:src/core/bae-codex-provider.ts", "source:src/core/bae-runtime-lock.ts"],
  };
  const json = JSON.stringify(decision);
  assert.ok(json.length > 500);
  const fragments = Array.from({ length: Math.ceil(json.length / 500) }, (_unused, index) => json.slice(index * 500, (index + 1) * 500));
  const summary = { steps: [{ decision: { action: "COMPLETE", hypotheses: fragments } }] } as never;
  assert.deepEqual(hypothesisRecords(summary, "no_change_json"), [decision]);
  assert.deepEqual(hypothesisRecords(summary, "candidate_json"), []);
  assert.deepEqual(hypothesisRecords({ steps: [{ decision: { action: "COMPLETE", hypotheses: ['{"reason":"untyped"}'] } }] } as never, "no_change_json"), []);
});

test("self-evolution research coverage requires source reads plus cross-file code and test search hits", () => {
  const required = ["src/core/autonomous-engineer.ts", "src/core/bae-codex-provider.ts"];
  const sourceReads = required.map((path) => ({
    toolId: "bae.read_file",
    decision: { arguments: { path } },
    toolResult: { status: "SUCCESS" },
  }));
  const codeSearches = [
    { toolId: "bae.search_code", decision: { arguments: { query: "planner budget" } }, toolResult: { status: "SUCCESS", data: { matches: [{ path: required[0] }, { path: required[1] }] } } },
    { toolId: "bae.search_code", decision: { arguments: { query: "thread resume" } }, toolResult: { status: "SUCCESS", data: { matches: [{ path: "src/core/bae-codex-provider.ts" }] } } },
  ];
  const testSearch = { toolId: "bae.search_tests", decision: { arguments: { query: "planner budget" } }, toolResult: { status: "SUCCESS", data: { matches: [{ path: "tests/autonomous-engineer.test.ts" }] } } };
  const complete = selfEvolutionResearchCoverage({ steps: [...sourceReads, ...codeSearches, testSearch] } as never, required);
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.matchedCodePaths, required);
  assert.deepEqual(complete.matchedTestPaths, ["tests/autonomous-engineer.test.ts"]);

  const incomplete = selfEvolutionResearchCoverage({ steps: [...sourceReads, ...codeSearches.slice(0, 1)] } as never, required);
  assert.equal(incomplete.complete, false);
});

test("scoped search evidence stays bounded while preserving match paths", () => {
  const boundedExcerpt = "context " + "x".repeat(500);
  const data = boundedScopedSearchData({
    query: "provider",
    matches: Array.from({ length: 20 }, (_unused, index) => ({
      path: index % 2 === 0 ? `core/file-${index}.ts` : `tests/file-${index}.test.ts`,
      excerpt: boundedExcerpt,
    })),
  }, "src");
  assert.equal(data.matches_truncated, true);
  assert.equal((data.matches as unknown[]).length, 8);
  assert.ok((data.matches as Array<{ path: string }>).every((match) => match.path.startsWith("src/")));
  assert.ok((data.matches as Array<{ path: string; excerpt?: string }>).every((match) => (match.excerpt?.length ?? 0) <= 180));
  assert.ok(JSON.stringify(data).length < 4_000);
  assert.equal(JSON.stringify(data).includes("context " + "x".repeat(500)), false);
});

test("self-evolution runtime reads a project snapshot and confines tests and candidate writes to its sibling lab", async (context) => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-bae-self-evolution-workspaces-"));
  const fixtureTest = "tests/workspace-isolation.test.ts";
  const targetFile = "src/workspace-isolation-target.ts";
  let research: ReturnType<typeof createSelfEvolutionResearchRuntime> | undefined;
  let candidate: ReturnType<typeof createSelfEvolutionCandidateRuntime> | undefined;
  try {
    const { projectRoot, labRoot } = createSelfEvolutionWorkspaceRoots(base);
    assert.equal(projectRoot === labRoot, false);
    assert.equal(projectRoot.startsWith(`${labRoot}${process.platform === "win32" ? "\\" : "/"}`), false);
    assert.equal(labRoot.startsWith(`${projectRoot}${process.platform === "win32" ? "\\" : "/"}`), false);
    writeFileSync(join(projectRoot, "src", targetFile.slice("src/".length)), "const value = 'project';\n", "utf8");
    writeFileSync(join(labRoot, "src", targetFile.slice("src/".length)), "const value = 'original';\n", "utf8");
    writeFileSync(join(projectRoot, fixtureTest), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('project-root test must not run', () => assert.fail('test escaped into project root'));\n", "utf8");
    writeFileSync(join(labRoot, fixtureTest), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('lab-root test passes', () => assert.equal(1 + 1, 2));\n", "utf8");

    research = createSelfEvolutionResearchRuntime(projectRoot, labRoot, join(base, "research.sqlite"), [fixtureTest]);
    assert.equal(research.config.root, projectRoot);
    assert.equal(research.config.labRoot, labRoot);
    const readTask = research.enqueue({ title: "Read project snapshot", goal: "Read only the project snapshot." });
    const read = await research.broker.invoke("bae.read_file", { path: "src/core/bae-runtime-lock.ts", maxChars: 1_000 }, readTask, new AbortController().signal);
    assert.equal(read.result.status, "SUCCESS");
    assert.match(String((read.result.data as { content?: unknown }).content), /BaeRuntimeLockError/u);
    const search = await research.broker.invoke("bae.search_code", { query: "BaeRuntimeLockError", limit: 5 }, readTask, new AbortController().signal);
    assert.equal(search.result.status, "SUCCESS");
    const matches = (search.result.data as { matches?: Array<{ path?: string }> }).matches ?? [];
    assert.ok(matches.some((match) => match.path === "src/core/bae-runtime-lock.ts"));

    const globSearch = await research.broker.invoke("bae.search_code", { query: "BaeRuntimeLockError", glob: "**/*.ts", limit: 5 }, readTask, new AbortController().signal);
    assert.equal(globSearch.result.status, "SUCCESS");
    const globMatches = (globSearch.result.data as { matches?: Array<{ path?: string }> }).matches ?? [];
    assert.ok(globMatches.some((match) => match.path === "src/core/bae-runtime-lock.ts"), "recursive TypeScript glob must match nested source files");
    const basenameGlobSearch = await research.broker.invoke("bae.search_code", { query: "BaeRuntimeLockError", glob: "*.ts", limit: 5 }, readTask, new AbortController().signal);
    assert.equal(basenameGlobSearch.result.status, "SUCCESS");
    const basenameMatches = (basenameGlobSearch.result.data as { matches?: Array<{ path?: string }> }).matches ?? [];
    assert.ok(basenameMatches.some((match) => match.path === "src/core/bae-runtime-lock.ts"), "basename TypeScript glob must match nested source files");

    const labTest = await research.broker.invoke("bae.run_tests", { files: [fixtureTest] }, readTask, new AbortController().signal);
    assert.equal(labTest.result.status, "SUCCESS", JSON.stringify(labTest.result));
    assert.equal((labTest.result.data as { testedFiles?: unknown[] }).testedFiles?.[0], fixtureTest);

    candidate = createSelfEvolutionCandidateRuntime(projectRoot, labRoot, join(base, "candidate.sqlite"), targetFile, [[fixtureTest]]);
    assert.equal(candidate.config.root, projectRoot);
    assert.equal(candidate.config.labRoot, labRoot);
    const writeTask = candidate.enqueue({ title: "Patch isolated lab", goal: "Patch the isolated candidate source.", mode: "autonomous-lab" });
    candidate.store.saveDecision(writeTask.taskId, 1, { schemaVersion: 1, action: "CALL_TOOL" } as never, false);
    candidate.store.saveStepResult(writeTask.taskId, 1, "bae.run_tests", {
      status: "ERROR",
      summary: "the candidate baseline fails as required",
      errorCode: "BAE_TEST_FAILED",
      retryable: false,
      data: { exitCode: 1, testedFiles: [fixtureTest], stderr: "baseline failure" },
    }, "FAILED");
    const patchResult = await candidate.broker.invoke("bae.replace_lab_text", {
      path: targetFile,
      oldText: "original",
      newText: "candidate",
    }, writeTask, new AbortController().signal);
    assert.equal(patchResult.result.status, "SUCCESS", JSON.stringify(patchResult.result));
    assert.equal(readFileSync(join(labRoot, targetFile), "utf8"), "const value = 'candidate';\n");
    assert.equal(readFileSync(join(projectRoot, targetFile), "utf8"), "const value = 'project';\n");
  } finally {
    research?.close();
    candidate?.close();
    try { rmSync(base, { recursive: true, force: true }); }
    catch (error) { context.diagnostic(`temporary workspace cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
});

test("pilot report creation fails closed on a concurrent path collision", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-report-exclusive-"));
  const reportPath = join(tempRoot, "report.json");
  try {
    writePilotReportExclusive(reportPath, "first");
    assert.equal(readFileSync(reportPath, "utf8"), "first");
    assert.throws(() => writePilotReportExclusive(reportPath, "second"), /path collision/u);
    assert.equal(readFileSync(reportPath, "utf8"), "first");
    assert.equal(existsSync(join(tempRoot, "report.json.tmp")), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("pilot source fingerprint excludes only its exact run artifact root", () => {
  const repository = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-fingerprint-"));
  const artifactRoot = join(repository, ".tmp", "bae-v1.5.1", "run-1");
  try {
    const initialized = spawnSync("git", ["init", "--quiet"], { cwd: repository, encoding: "utf8", windowsHide: true });
    assert.equal(initialized.status, 0, initialized.stderr);
    writeFileSync(join(repository, "source.ts"), "export const source = true;\n", "utf8");
    const before = productionFingerprint(repository, artifactRoot);
    assert.equal(before.available, true, before.reason);

    mkdirSync(artifactRoot, { recursive: true });
    writeFileSync(join(artifactRoot, "report.json"), "{}\n", "utf8");
    const afterArtifact = productionFingerprint(repository, artifactRoot);
    assert.equal(afterArtifact.available, true, afterArtifact.reason);
    assert.equal(afterArtifact.gitStatusDigest, before.gitStatusDigest);
    assert.equal(afterArtifact.treeHash, before.treeHash);

    writeFileSync(join(repository, "unrelated.md"), "user change\n", "utf8");
    const afterUnrelatedChange = productionFingerprint(repository, artifactRoot);
    assert.equal(afterUnrelatedChange.available, true, afterUnrelatedChange.reason);
    assert.notEqual(afterUnrelatedChange.gitStatusDigest, afterArtifact.gitStatusDigest);
    assert.notEqual(afterUnrelatedChange.treeHash, afterArtifact.treeHash);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("pilot report validation rejects a symlinked output parent before writing outside the artifact tree", (context) => {
  const repository = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-report-link-"));
  const outside = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-report-outside-"));
  const priorArtifactRoot = process.env.BLACKBIRD_BAE_V15_ARTIFACT_ROOT;
  const priorReportPath = process.env.BLACKBIRD_BAE_V13_REPORT_PATH;
  try {
    const run = createBaeV151ArtifactDirectories(repository, "report-link");
    try {
      symlinkSync(outside, join(run.validation, "escape"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`directory links are unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    process.env.BLACKBIRD_BAE_V15_ARTIFACT_ROOT = run.root;
    process.env.BLACKBIRD_BAE_V13_REPORT_PATH = join(run.validation, "escape", "report.json");
    assert.throws(
      () => validateNewReportPaths(process.env.BLACKBIRD_BAE_V13_REPORT_PATH!, join(run.validation, "escape", "archive.json"), run.validation),
      /symlinks/u,
    );
    assert.equal(existsSync(join(outside, "report.json")), false);
  } finally {
    if (priorArtifactRoot === undefined) delete process.env.BLACKBIRD_BAE_V15_ARTIFACT_ROOT;
    else process.env.BLACKBIRD_BAE_V15_ARTIFACT_ROOT = priorArtifactRoot;
    if (priorReportPath === undefined) delete process.env.BLACKBIRD_BAE_V13_REPORT_PATH;
    else process.env.BLACKBIRD_BAE_V13_REPORT_PATH = priorReportPath;
    rmSync(repository, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("line-count host factory preserves the tested bounded contract", () => {
  const contract = {
    toolId: "bae.line_count",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string", maxLength: 500, description: "one bounded relative path" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["path", "lineCount"],
      properties: { path: { type: "string", description: "the returned relative path" }, lineCount: { type: "integer", minimum: 0, description: "non-negative line count" } },
      additionalProperties: false,
    },
  };
  const tool = capabilityFactory({ capabilityId: "bae_cap_test", name: "Bounded line-count capability", version: "1.0.0", permissions: ["bae.read"], contract }, "C:\\lab");
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema, contract.inputSchema);
  assert.deepEqual(tool.resultSchema, contract.outputSchema);
  assert.equal(tool.risk, "READ_ONLY");
  assert.deepEqual(tool.permissions, ["bae.read"]);
});

test("capability host factory accepts an independently named bounded measurement", () => {
  const contract = {
    tool_id: "bae.file_size",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string", maxLength: 500, description: "one bounded relative path" } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["path", "byteSize"],
      properties: { path: { type: "string", description: "the returned relative path" }, byteSize: { type: "integer", minimum: 0, description: "non-negative byte size" } },
      additionalProperties: false,
    },
  };
  const tool = capabilityFactory({ capabilityId: "bae_cap_size_test", name: "Fixture size observation", version: "1.0.0", permissions: ["bae.read"], contract }, "C:\\lab");
  assert.ok(tool);
  assert.equal(tool.id, "bae.file_size");
  assert.deepEqual(tool.resultSchema, contract.outputSchema);
});

test("capability host factory accepts the advertised measurement field", () => {
  const contract = {
    toolId: "bae.measure_text_file",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string", maxLength: 500 } },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["path", "measurement"],
      properties: { path: { type: "string" }, measurement: { type: "number", minimum: 0 } },
      additionalProperties: false,
    },
  };
  const tool = capabilityFactory({ capabilityId: "bae_cap_measurement_test", name: "Text measurement", version: "1.0.0", permissions: ["bae.read"], contract }, "C:\\lab");
  assert.ok(tool);
  assert.equal(tool.id, "bae.measure_text_file");
  assert.deepEqual(tool.resultSchema, contract.outputSchema);
});

test("self-evolution accepts only a complete candidate bound to an allowed BAE source and fixed test", () => {
  const candidate = {
    type: "candidate_json",
    title: "Restore persisted provider thread state",
    problem: "a persisted provider thread is not restored after restart",
    evidence: "provider state is written after every planner call",
    evidence_refs: ["source:src/core/bae-codex-provider.ts"],
    cause: "the resume path ignores the saved turn count",
    hypothesis: "restoring the saved thread id will avoid rebuilding the prior context",
    benefit: "recovery resumes with bounded context",
    risk: "a stale thread may be resumed",
    baseline: "tests/bae-v12-provider.test.ts lacks the restart case",
    verification: "restart a runtime and observe the same thread id",
    success_criteria: "same thread resumes and all focused checks pass",
    rejection_criteria: "reject if the thread rebuilds or a held-out test fails",
    path: "src/core/bae-codex-provider.ts",
    test_file: "tests/bae-v12-provider.test.ts",
    proposed_change: "restore bounded task thread metadata on open",
  };
  const result = validateSelfEvolutionCandidate(candidate, ["source:src/core/bae-codex-provider.ts"], ["src/core/bae-codex-provider.ts"]);
  assert.equal(result.valid, true);
  assert.deepEqual(result.target, { testFile: "tests/bae-v12-provider.test.ts", heldOutTestFile: "tests/bae-continuous-operation.test.ts" });
});

test("self-evolution rejects candidates with unbound evidence, arbitrary paths, or mismatched tests", () => {
  const candidate = {
    type: "candidate_json", title: "Observed runtime lock issue", problem: "observed issue", evidence: "source behavior", evidence_refs: ["source:src/core/bae-runtime-lock.ts"],
    cause: "cause", hypothesis: "hypothesis", benefit: "benefit", risk: "risk", baseline: "measured baseline", verification: "focused test",
    success_criteria: "success", rejection_criteria: "reject on regression", path: "src/core/bae-runtime-lock.ts",
    test_file: "tests/autonomous-engineer.test.ts", proposed_change: "bounded correction",
  };
  assert.equal(validateSelfEvolutionCandidate(candidate, candidate.evidence_refs as string[], ["src/core/bae-runtime-lock.ts"]).valid, false);
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, test_file: "tests/bae-runtime-lock.test.ts" }, [], ["src/core/bae-runtime-lock.ts"]).valid, false);
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, path: "src/core/any-other-file.ts", evidence_refs: ["source:src/core/any-other-file.ts"] }, ["source:src/core/any-other-file.ts"], ["src/core/any-other-file.ts"]).valid, false);
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, rejection_criteria: "" }, candidate.evidence_refs as string[], ["src/core/bae-runtime-lock.ts"]).valid, false);
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, test_file: "tests/bae-runtime-lock.test.ts" }, candidate.evidence_refs as string[], ["src/core/autonomous-engineer.ts"]).reason, "candidate source path was not successfully read during the research task");
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, title: "" }, candidate.evidence_refs as string[], ["src/core/bae-runtime-lock.ts"]).valid, false);
  assert.equal(validateSelfEvolutionCandidate({ ...candidate, extra: "unadvertised" }, candidate.evidence_refs as string[], ["src/core/bae-runtime-lock.ts"]).valid, false);
});

test("self-evolution NO_CHANGE requires a concrete typed reason and three distinct read source refs", () => {
  const allowed = ["source:src/core/autonomous-engineer.ts", "source:src/core/bae-codex-provider.ts", "source:src/core/bae-runtime-lock.ts"];
  const observed = allowed.map((reference) => reference.slice("source:".length));
  const record = { type: "no_change_json", reason: "No supported behavior defect was found in the inspected code and tests.", evidence_refs: allowed };
  assert.equal(validateSelfEvolutionNoChange(record, allowed, observed, true, 0), true);
  assert.equal(validateSelfEvolutionNoChange({ ...record, extra: "unexpected" }, allowed, observed, true, 0), false);
  assert.equal(validateSelfEvolutionNoChange({ ...record, reason: "none" }, allowed, observed, true, 0), false);
  assert.equal(validateSelfEvolutionNoChange({ ...record, evidence_refs: [allowed[0], allowed[0], allowed[2]] }, allowed, observed, true, 0), false);
  assert.equal(validateSelfEvolutionNoChange({ ...record, evidence_refs: [allowed[0], allowed[1], "source:src/core/ai-panic.ts"] }, allowed, observed, true, 0), false);
  assert.equal(validateSelfEvolutionNoChange(record, allowed, observed, true, 1), false);
  assert.equal(validateSelfEvolutionNoChange(record, allowed, observed, false, 0), false);
});

test("self-evolution status requires evidence and preserves blocked or rejected outcomes", () => {
  const base = { taskOutcome: "COMPLETED", researchComplete: true, productionUnchanged: true, providerTimeout: false };
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: true, candidateCount: 0, candidateValid: false }), "NO_CHANGE");
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: false, candidateCount: 0, candidateValid: false }), "FAIL");
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: false, candidateCount: 1, candidateValid: false }), "CANDIDATE_REJECTED");
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: false, candidateCount: 1, candidateValid: true, experimentStatus: "CANDIDATE_ACCEPTED" }), "CANDIDATE_ACCEPTED");
  assert.equal(classifySelfEvolutionStatus({ ...base, providerTimeout: true, noChangeVerified: false, candidateCount: 1, candidateValid: true, experimentStatus: "CANDIDATE_ACCEPTED" }), "CANDIDATE_ACCEPTED");
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: false, candidateCount: 1, candidateValid: true, experimentStatus: "CANDIDATE_REJECTED" }), "CANDIDATE_REJECTED");
  assert.equal(classifySelfEvolutionStatus({ ...base, noChangeVerified: false, candidateCount: 1, candidateValid: true, experimentStatus: "BLOCKED" }), "BLOCKED");
  assert.equal(classifySelfEvolutionStatus({ ...base, taskOutcome: "BLOCKED", noChangeVerified: false, candidateCount: 1, candidateValid: true }), "BLOCKED");
  assert.equal(classifySelfEvolutionStatus({ ...base, providerTimeout: true, noChangeVerified: true, candidateCount: 0, candidateValid: false }), "NO_CHANGE");
  assert.equal(classifySelfEvolutionStatus({ ...base, providerTimeout: true, noChangeVerified: false, candidateCount: 0, candidateValid: false }), "FAIL");
});
