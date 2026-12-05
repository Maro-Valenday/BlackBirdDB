/**
 * §20 EVAL DATASET + §21 OBSERVABILITY — TASK.md, for `src/cluster/eval/graders.ts`,
 * `src/cluster/eval/harness.ts` and `src/cluster/trace.ts`.
 *
 * WHAT THIS FILE ASSERTS AND HOW
 * -------------------------------
 * Three claims in §20/§21 are claims about INSTRUMENTS, so each is closed by its own
 * instrument rather than by a code read:
 *
 *   1. THE VOCABULARIES ARE CLOSED AND FROZEN. Asserted by mutation: each exported
 *      array is checked for `Object.isFrozen` AND its exact contents are compared
 *      element-by-element, because a count alone would not catch a renamed member.
 *   2. `grade` IS TOTAL. Asserted by an exhaustive hostile-input sweep that also
 *      asserts the result shape, since "did not throw" is also true of a result that
 *      invented a verdict.
 *   3. A SECRET PLANTED IN EVERY FREE-TEXT FIELD APPEARS IN NO WRITTEN COLUMN.
 *      Asserted against the RAW row read back with `SELECT *`, not against the
 *      redacted object the writer returned, because the writer returning a redacted
 *      object says nothing about the row. Two negative controls (NC-a / NC-b) prove
 *      the detector can actually fail on this host: a scan that cannot find anything
 *      would also pass this test.
 *
 * TWO MEASURED DEFECTS IN EXISTING CODE ARE REPORTED, NOT PAPERED OVER
 * --------------------------------------------------------------------
 * DEFECT-A (`src/core/telemetry.ts`) — WAS A REAL DEFECT, NOW FIXED, KEPT AS HISTORY
 * --------------------------------------------------------------------------------
 * `redactCredentials`'s `KEY_VALUE_PATTERN` could NOT match the JSON shape
 * `{"api_key":"secret"}`, because a `"` sat between the key and the `:`. `trace.ts`
 * compensated with its own key-aware pass. That leak has since been FIXED in
 * `telemetry.ts`: `redactCredentials` now catches the JSON shape ITSELF, so
 * `trace.ts`'s pass is defence in depth rather than the only thing standing between a
 * planted secret and a written column. THIS PARAGRAPH IS HISTORY, NOT CURRENT BEHAVIOUR:
 *   - NC-a still proves `redactCredentials` catches `key=value` (the detector is not inert).
 *   - NC-b no longer proves it MISSES the JSON shape. That tripwire was INVERTED and is now
 *     titled `NC-b (INVERTED): redactCredentials DOES catch the JSON shape — the DEFECT-A
 *     tripwire is retired`, so a re-introduced leak FAILS this suite instead of passing it.
 *     Its verbatim original title and body are quoted inside that test for the record.
 *
* DEFECT-B (`src/core/migrate-v3.ts`) — WAS A REAL DEFECT, NOW FIXED, KEPT AS HISTORY
 * ----------------------------------------------------------------------------------
 * `eval_results` and `eval_scores` carried no foreign key to `eval_runs`, so deleting a
 * run orphaned its rows, and `PRAGMA foreign_key_check` reported those orphans as clean
 * because there was no constraint to check. That has since been FIXED: `MIGRATION_V4`
 * rebuilds both tables with `REFERENCES eval_runs(run_id) ON DELETE CASCADE`. THIS
 * PARAGRAPH IS HISTORY, NOT CURRENT BEHAVIOUR:
 *   - The test that documented the defect has been INVERTED and is now titled
 *     `DEFECT-B (INVERTED - the defect is FIXED by migration 4): deleting an eval run
 *     CASCADES, it does not orphan rows`, so re-introducing the missing FK FAILS this
 *     suite instead of passing it. Its verbatim original title and body are quoted
 *     inside that test for the record, exactly as DEFECT-A did above.
 *   - It still measures through `runSuite` -> `persistRun`, the product's own writer,
 *     and it RETAINS the pre-DELETE `> 0` assertions, so the inverted `=== 0` cannot be
 *     satisfied by a run that wrote nothing.
 *   - Migration idempotency, rollback safety, the orphan-drop report and the
 *     per-connection `PRAGMA foreign_keys` value live in
 *     `tests/cluster-19-eval-fk.test.ts`, which owns them once rather than twice.
 *
 * HARD RULES CHECKED BY SOURCE GREP (SPEC §5)
 * -------------------------------------------
 * No `node:child_process`, no spawn, no socket, no network client in the three files;
 * no `src/core/**` import from inside `src/core/**`; no import of a package absent
 * from `package.json`. §5 has no runtime test — a grep is the only instrument for a
 * claim about absence — so the greps are written to be able to fail: each asserts
 * against a needle that a seeded copy of the file would contain.
 *
 * FIXTURES
 * --------
 * Every database is a real `openMigratedStore()` file inside `withFreshDir`, i.e.
 * through `tests/support/portable.ts`. Nothing here opens a socket, spawns a process
 * or reads a network resource.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openMigratedStore } from "./support/migrated-store.ts";
import { withFreshDir } from "./support/portable.ts";

import {
  GRADER_KINDS,
  GRADER_KIND_EVIDENCE,
  GRADE_VERDICTS,
  GRADE_SCORE_SOURCES,
  DEFAULT_COMPILER_DIAGNOSTIC_PATTERN,
  isGraderKind,
  grade,
  gradeDetail,
  type GraderSpec,
  type GraderInvocation,
  type JudgeRequest,
} from "../src/cluster/eval/graders.ts";

import {
  METRIC_NAMES,
  METRIC_DIRECTIONS,
  METRIC_UNITS,
  RATIO_NAMES,
  RUN_STATUSES,
  REGRESSION_KINDS,
  isMetricName,
  isRunStatus,
  parseClusterVersion,
  readPackageClusterVersion,
  isEvalStoreAvailable,
  runSuite,
  persistRun,
  readRun,
  compareRuns,
  type EvalSuite,
  type EvalTask,
  type TaskOutcome,
  type EvalRunResult,
} from "../src/cluster/eval/harness.ts";

import {
  TRACE_COLUMNS,
  CACHE_STATUSES,
  LOCAL_IDENTITY_CACHE_STATUS,
  VERIFICATION_RESULTS,
  TOKEN_METHODS,
  TRACE_JSON_MAX_CHARS,
  isCacheStatus,
  isVerificationResult,
  isTraceStoreAvailable,
  writeTrace,
  readTrace,
  trimTraces,
} from "../src/cluster/trace.ts";

/* ========================================================================== */
/* 0. the three module paths, resolved once                                  */
/* ========================================================================== */

const ROOT = join(import.meta.dirname, "..");
const GRADERS_PATH = join(ROOT, "src", "cluster", "eval", "graders.ts");
const HARNESS_PATH = join(ROOT, "src", "cluster", "eval", "harness.ts");
const TRACE_PATH = join(ROOT, "src", "cluster", "trace.ts");
const TELEMETRY_PATH = join(ROOT, "src", "core", "telemetry.ts");

function readSource(path: string): string {
  return readFileSync(path, "utf8");
}

/** A v3 store handle, closed by the caller. */
function freshStore(dir: string, name = "blackbird.db") {
  const store = openMigratedStore({ path: join(dir, name) });
  return store;
}

/**
 * The EXECUTABLE text of a source file: comments and string/template literals are
 * replaced by spaces, line structure preserved.
 *
 * WHY THIS EXISTS (measured twice): a grep over raw source cannot tell code from
 * prose, and all three of these files DISCUSS the things the hard rules forbid -
 * `graders.ts` carries a comment saying "no node:child_process anywhere in this
 * file", which is exactly the needle the rule greps for. Grepping raw text failed
 * on the very files that satisfy the rule. Blanking comments and literals is what
 * makes the grep about CODE, and each rule test carries a POSITIVE CONTROL proving
 * the blanker did not simply blank everything.
 */
function codeOnly(source: string): string {
  const out = source.split("");
  const blank = (i: number): void => {
    if (out[i] !== "\n") out[i] = " ";
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") {
        blank(i);
        i++;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] !== "\n") blank(i);
        i++;
      }
      blank(i);
      blank(i + 1);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      blank(i);
      i++;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === "\\") {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        blank(i);
        i++;
      }
      blank(i);
      i++;
      continue;
    }
    i++;
  }
  return out.join("");
}

/* ========================================================================== */
/* 1. §20's seven grader kinds are frozen, closed and in §20's order          */
/* ========================================================================== */

test("§20 grader kinds: exactly seven, frozen, in the order TASK.md lists them", () => {
  assert.deepEqual(
    [...GRADER_KINDS],
    [
      "exact_match",
      "regex",
      "json_schema",
      "test_result",
      "compiler_result",
      "custom_script",
      "llm_judge",
    ],
  );
  assert.equal(Object.isFrozen(GRADER_KINDS), true, "GRADER_KINDS must be frozen");
  assert.equal(GRADER_KINDS.length, 7);
});

test("§20 grader kinds: the kind list is CLOSED - an eighth kind cannot be admitted", () => {
  // Negative control on the guard itself: if `isGraderKind` accepted anything, the
  // three rejections below would fail, so the acceptances are not vacuous.
  assert.equal(isGraderKind("exact_match"), true);
  assert.equal(isGraderKind("llm_judge"), true);
  assert.equal(isGraderKind("llmJudge"), false);
  assert.equal(isGraderKind("exact match"), false);
  assert.equal(isGraderKind(""), false);
  assert.equal(isGraderKind(null), false);
  assert.equal(isGraderKind(undefined), false);
  assert.equal(isGraderKind(7), false);
  assert.equal(isGraderKind({ kind: "exact_match" }), false);
});

test("every grader kind has a non-empty evidence string naming what it measures", () => {
  assert.equal(Object.keys(GRADER_KIND_EVIDENCE).length, 7);
  for (const kind of GRADER_KINDS) {
    const note = GRADER_KIND_EVIDENCE[kind];
    assert.equal(typeof note, "string", `GRADER_KIND_EVIDENCE[${kind}] must be a string`);
    assert.ok(note.trim().length > 0, `GRADER_KIND_EVIDENCE[${kind}] must not be empty`);
  }
});

test("§20 verdict and score-source vocabularies are frozen and closed", () => {
  assert.deepEqual([...GRADE_VERDICTS], ["PASS", "FAIL", "UNSCORABLE"]);
  assert.equal(Object.isFrozen(GRADE_VERDICTS), true);
  assert.ok(Object.isFrozen(GRADE_SCORE_SOURCES));
  assert.ok(GRADE_SCORE_SOURCES.includes("judge_passed_boolean" as never));
});

/* ========================================================================== */
/* 2. §20's nine metrics, and §22's directions                               */
/* ========================================================================== */

test("§20 metrics: exactly nine, frozen, in TASK.md's order", () => {
  assert.deepEqual(
    [...METRIC_NAMES],
    [
      "success_rate",
      "tool_accuracy",
      "memory_relevance",
      "context_tokens",
      "output_tokens",
      "latency",
      "verification_success",
      "retry_count",
      "cache_hit",
    ],
  );
  assert.equal(Object.isFrozen(METRIC_NAMES), true);
  assert.equal(METRIC_NAMES.length, 9);
});

test("§22 directions: lower_is_better for exactly the four named metrics", () => {
  const lower: string[] = [];
  for (const metric of METRIC_NAMES) {
    assert.ok(metric in METRIC_DIRECTIONS, `METRIC_DIRECTIONS is missing ${metric}`);
    assert.ok(metric in METRIC_UNITS, `METRIC_UNITS is missing ${metric}`);
    assert.equal(typeof METRIC_UNITS[metric], "string");
    assert.ok(METRIC_UNITS[metric].trim().length > 0, `${metric} has no unit`);
    if (METRIC_DIRECTIONS[metric] === "lower_is_better") lower.push(metric);
  }
  assert.deepEqual(lower, ["context_tokens", "output_tokens", "latency", "retry_count"]);
});

test("METRIC_DIRECTIONS and METRIC_UNITS cover every metric and nothing else", () => {
  // Key-set equality, not a length: a direction for a metric that does not exist
  // would inflate a count while proving nothing.
  assert.deepEqual(Object.keys(METRIC_DIRECTIONS).sort(), [...METRIC_NAMES].sort());
  assert.deepEqual(Object.keys(METRIC_UNITS).sort(), [...METRIC_NAMES].sort());
  assert.deepEqual([...new Set(Object.values(METRIC_DIRECTIONS))].sort(), [
    "higher_is_better",
    "lower_is_better",
  ]);
});

test("metric name guard is closed", () => {
  assert.equal(isMetricName("success_rate"), true);
  assert.equal(isMetricName("quality_per_cost"), false, "quality_per_cost is not one of §20's nine");
  assert.equal(isMetricName("Success_Rate"), false);
  assert.equal(isMetricName(null), false);
  assert.equal(isMetricName(0), false);
});

test("§22 ratios and §20 run statuses are frozen and closed", () => {
  assert.ok(Object.isFrozen(RATIO_NAMES));
  assert.ok(Object.isFrozen(RUN_STATUSES));
  assert.deepEqual([...RUN_STATUSES], ["completed", "degraded", "empty"]);
  assert.equal(isRunStatus("completed"), true);
  assert.equal(isRunStatus("finished"), false);
  assert.equal(isRunStatus(null), false);
  assert.ok(Object.isFrozen(REGRESSION_KINDS));
});

/* ==== 9. the numbers themselves: two tasks, identical metric shapes ==== */

/**
 * Two tasks that BOTH report every metric, so every aggregate has an exact expected
 * value. A suite where only one task reports a metric cannot distinguish "one
 * sample" from "two samples", so the arithmetic would be untestable there.
 */
function twoTaskMetrics(a: Record<string, unknown>, b: Record<string, unknown>) {
  const seen: string[] = [];
  const suite: EvalSuite = {
    suite_id: "arith",
    tasks: [
      { task_id: "a", grader: { kind: "exact_match", expected: "ok" } },
      { task_id: "b", grader: { kind: "exact_match", expected: "ok" } },
    ],
  };
  const runner = (task: EvalTask): TaskOutcome => {
    seen.push(task.task_id);
    return {
      output: "ok",
      duration_ms: task.task_id === "a" ? 10 : 30,
      metrics: (task.task_id === "a" ? a : b) as never,
    };
  };
  return { suite, seen, runner };
}

test("the nine metrics aggregate over exactly the tasks that reported them", async () => {
  const { suite, seen, runner } = twoTaskMetrics(
    {
      success: true, tool_calls: 4, tool_calls_correct: 3,
      memories_selected: 4, memories_relevant: 2,
      memory_tokens: 200, history_tokens: 40, tool_tokens: 60, context_tokens: 300,
      output_tokens: 10, latency_ms: 10,
      verification_run: true, verification_pass: true,
      retry_count: 0, cache_evaluated: true, cache_hit_observed: true,
    },
    {
      success: false, tool_calls: 4, tool_calls_correct: 2,
      memories_selected: 4, memories_relevant: 3,
      memory_tokens: 200, history_tokens: 40, tool_tokens: 60, context_tokens: 300,
      output_tokens: 30, latency_ms: 30,
      verification_run: true, verification_pass: false,
      retry_count: 2, cache_evaluated: true, cache_hit_observed: false,
    },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  assert.deepEqual(seen, ["a", "b"], "the runner is called once per task, in suite order");

  const by = new Map(run.scores.map((s) => [s.metric, s]));
  for (const [metric, expected] of [
    // MEASURED: `success_rate` is the GRADER's PASS rate over graded tasks, not the
    // runner's own `metrics.success`. Both tasks PASS here (`output: "ok"` against
    // `exact_match "ok"`), so the rate is 1 even though task "b" reported
    // `success: false`. The verdict is the single authority on that fact.
    ["success_rate", 1],
    ["tool_accuracy", 5 / 8],
    ["memory_relevance", 5 / 8],
    // MEASURED against harness.ts: `context_tokens` and `output_tokens` are SUMS over
    // the tasks that reported them (300+300 and 10+30), `latency` is a MEAN (10+30)/2,
    // and `retry_count` is a SUM (0+2). `METRIC_UNITS` used to say only
    // "estimated-or-measured tokens", which is exactly what this test mis-asserted
    // against; the units now NAME the aggregation, because an ambiguous unit string is
    // what makes a reader guess wrong.
    ["context_tokens", 600],
    ["output_tokens", 40],
    ["latency", 20],
    ["verification_success", 0.5],
    ["retry_count", 2],
    ["cache_hit", 0.5],
  ] as Array<[string, number]>) {
    const score = by.get(metric as never);
    assert.ok(score, `${metric} missing from the run`);
    assert.equal(score.available, true, `${metric} should be measured here`);
    assert.equal(score.value, expected, `${metric} aggregate`);
    assert.equal(score.samples, 2, `${metric} must record how many tasks contributed`);
  }
});

test("success_rate is the GRADER's PASS rate, so a verdict mix halves it", async () => {
  const suite: EvalSuite = {
    suite_id: "verdict-mix",
    tasks: [
      { task_id: "a", grader: { kind: "exact_match", expected: "ok" } },
      { task_id: "b", grader: { kind: "exact_match", expected: "ok" } },
    ],
  };
  const run = await runSuite(null, suite, {
    started_at: AT,
    runner: (task): TaskOutcome => ({
      output: task.task_id === "a" ? "ok" : "not ok",
      metrics: { success: true },
    }),
  });
  const score = run.scores.find((s) => s.metric === "success_rate");
  assert.equal(score?.available, true);
  assert.equal(score?.value, 0.5, "one PASS and one FAIL is a 0.5 success rate");
  assert.equal(score?.samples, 2);
  assert.equal(run.status, "completed");
});

test("a metric only ONE task reports is still measured, and its sample count says so", async () => {
  const { suite, runner } = twoTaskMetrics(
    { success: true, cache_evaluated: true, cache_hit_observed: true },
    { success: false },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  const by = new Map(run.scores.map((s) => [s.metric, s]));
  const cache = by.get("cache_hit" as never);
  assert.equal(cache?.available, true);
  assert.equal(cache?.value, 1);
  assert.equal(cache?.samples, 1, "one task contributed; claiming two would be a fabricated count");
  const success = by.get("success_rate" as never);
  assert.equal(success?.samples, 2);
  const tokens = by.get("context_tokens" as never);
  assert.equal(tokens?.available, false, "no task reported context tokens");
  assert.equal(tokens?.value, null);
});

test("cache_evaluated FALSE is UNAVAILABLE, because nothing was observed", async () => {
  const { suite, runner } = twoTaskMetrics(
    { success: true, cache_evaluated: false },
    { success: true, cache_evaluated: false },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  const cache = run.scores.find((s) => s.metric === "cache_hit");
  assert.equal(cache?.available, false);
  assert.equal(cache?.value, null, "an unobserved cache is not a 0% hit rate");
  assert.ok(cache!.reason.length > 0);
});

test("verification that was NOT RUN does not become a 0% verification success", async () => {
  const { suite, runner } = twoTaskMetrics(
    { success: true, verification_run: false },
    { success: true, verification_run: true, verification_pass: true },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  const score = run.scores.find((s) => s.metric === "verification_success");
  assert.equal(score?.available, true);
  assert.equal(score?.samples, 1, "only the task that verified contributed");
  assert.equal(score?.value, 1);
});

test("a task whose runner THROWS is not_run + UNSCORABLE, and the run degrades", async () => {
  const suite: EvalSuite = {
    suite_id: "throwing-runner",
    tasks: [
      { task_id: "ok", grader: { kind: "exact_match", expected: "x" } },
      { task_id: "boom", grader: { kind: "exact_match", expected: "x" } },
    ],
  };
  const run = await runSuite(null, suite, {
    started_at: "2026-01-01T00:00:00.000Z",
    runner: (task) => {
      if (task.task_id === "boom") throw new Error("the cluster under test crashed");
      return { output: "x", metrics: { success: true } };
    },
  });
  const boom = run.results.find((r) => r.task_id === "boom");
  assert.equal(boom?.verdict, "UNSCORABLE");
  assert.equal(boom?.not_run, true);
  assert.equal(boom?.score, null);
  assert.equal(run.status, "degraded", "a partly measured run must not read as completed");
  assert.equal(run.results.find((r) => r.task_id === "ok")?.verdict, "PASS");
});

/* ==== 10. §22's ratios, measured or UNAVAILABLE with the missing operand named ==== */

test("§22 ratios are all enumerated, and each is measured or says which operand is missing", async () => {
  const { suite, runner } = twoTaskMetrics(
    { success: true, tool_calls: 4, memories_selected: 4, memories_relevant: 3, context_tokens: 300, memory_tokens: 200, history_tokens: 40, tool_tokens: 60 },
    { success: true, tool_calls: 4, memories_selected: 4, memories_relevant: 3, context_tokens: 300, memory_tokens: 200, history_tokens: 40, tool_tokens: 60 },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });

  assert.equal(run.ratios.length, RATIO_NAMES.length);
  assert.deepEqual(run.ratios.map((r) => r.ratio), [...RATIO_NAMES]);
  for (const ratio of run.ratios) {
    assert.ok(ratio.section.startsWith("§"), `${ratio.ratio} must name its §22 line`);
    assert.ok(ratio.reason.length > 0, `${ratio.ratio} must say how it was computed or why not`);
    assert.ok(Object.keys(ratio.operands).length > 0, `${ratio.ratio} must expose its operands`);
    if (!ratio.available) {
      assert.equal(ratio.value, null, `${ratio.ratio} unavailable must be null`);
      const missing = Object.entries(ratio.operands).filter(([, v]) => v === null);
      assert.ok(
        missing.length > 0,
        `${ratio.ratio} is UNAVAILABLE but reports every operand as present`,
      );
      assert.ok(
        ratio.reason.toLowerCase().includes("unavailable") || ratio.reason.length > 0,
        `${ratio.ratio} must state why`,
      );
    } else {
      assert.equal(typeof ratio.value, "number");
    }
  }
});

test("quality_per_cost is declared UNAVAILABLE with a reason, never guessed at", async () => {
  const { suite, runner } = twoTaskMetrics({ success: true, output_tokens: 10 }, { success: true, output_tokens: 30 });
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  assert.ok(
    !RATIO_NAMES.includes("quality_per_cost" as never) ||
      run.ratios.find((r) => r.ratio === "quality_per_cost")?.available === false,
    "there is no price table in this repository, so quality per cost cannot be measured here",
  );
  const qpc = run.ratios.find((r) => r.ratio === "quality_per_cost");
  if (qpc !== undefined) {
    assert.equal(qpc.value, null);
    assert.ok(qpc.reason.length > 0, "an unavailable ratio must still say why");
  }
});

test("quality_per_cost is declared UNAVAILABLE with a reason, never guessed at", async () => {
  assert.ok(RATIO_NAMES.includes("quality_per_cost" as never), "§22 names it, so §20 must answer it");
  const { suite, runner } = twoTaskMetrics(
    { success: true, output_tokens: 10, latency_ms: 5 },
    { success: true, output_tokens: 30, latency_ms: 9 },
  );
  const run = await runSuite(null, suite, { started_at: "2026-01-01T00:00:00.000Z", runner });
  const qpc = run.ratios.find((r) => r.ratio === "quality_per_cost");
  assert.ok(qpc !== undefined, "the ratio must be present and answer UNAVAILABLE");
  assert.equal(qpc.available, false, "there is no price table in this repository");
  assert.equal(qpc.value, null, "an unpriceable ratio is null, not 0");
  assert.ok(qpc.reason.length > 0, "an unavailable ratio must still say why");
  assert.ok(
    Object.values(qpc.operands).some((v) => v === null),
    "the missing operand must be visible, not merely asserted in prose",
  );
});

/* ==== 11. persistence into eval_runs / eval_results / eval_scores ==== */

const AT = "2026-01-01T00:00:00.000Z";

function rowCount(db: { prepare(sql: string): { get(...a: never[]): unknown } }, sql: string): number {
  const row = db.prepare(sql).get() as { n?: number } | undefined;
  assert.ok(row !== undefined, `no row returned by: ${sql}`);
  return Number(row?.n ?? -1);
}

test("runSuite with a db persists one eval_runs row, one eval_results row per task", async () => {
  await withFreshDir("eval-persist", async (dir) => {
    const store = freshStore(dir);
    try {
      const { suite, runner } = twoTaskMetrics(
        { success: true, tool_calls: 2, output_tokens: 10, latency_ms: 4 },
        { success: false, tool_calls: 2, output_tokens: 30, latency_ms: 6 },
      );
      const run = await runSuite(store.db, suite, { started_at: AT, runner, run_id: "run-persist-1" });
      assert.equal(run.persisted, true);

      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_runs"), 1);
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results"), 2);

      const stored = store.db
        .prepare("SELECT suite, cluster_version, status, started_at FROM eval_runs WHERE run_id = ?")
        .get("run-persist-1") as Record<string, unknown>;
      assert.equal(stored.suite, "arith");
      assert.equal(stored.cluster_version, run.cluster_version);
      assert.equal(stored.status, "completed");
      assert.equal(stored.started_at, AT, "the injected stamp is what is stored, not a re-read clock");
    } finally {
      store.close();
    }
  });
});

test("only MEASURED metrics reach eval_scores — an unmeasured metric is never a stored 0", async () => {
  await withFreshDir("eval-scores", async (dir) => {
    const store = freshStore(dir);
    try {
      const { suite, runner } = twoTaskMetrics(
        { success: true, output_tokens: 10 },
        { success: false, output_tokens: 30 },
      );
      const run = await runSuite(store.db, suite, { started_at: AT, runner, run_id: "run-scores-1" });
      const measured = run.scores.filter((s) => s.available).map((s) => s.metric);
      const stored = store.db
        .prepare("SELECT metric, value FROM eval_scores WHERE run_id = ?")
        .all("run-scores-1") as Array<{ metric: string; value: number | null }>;
      assert.deepEqual(stored.map((r) => r.metric).sort(), [...measured].sort());
      assert.ok(stored.length > 0, "this suite measured something, so rows must exist");
      for (const row of stored) {
        assert.notEqual(row.value, null, `${row.metric} was measured, so NULL would understate it`);
      }
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_scores"), measured.length);
    } finally {
      store.close();
    }
  });
});

/* ==== 12. two runs are comparable, so a regression between them is detectable ==== */

/** The SAME suite for both runs — comparability is a precondition, not an accident. */
function compareSuite(): EvalSuite {
  return {
    suite_id: "compare",
    tasks: [
      { task_id: "t1", grader: { kind: "exact_match", expected: "ok" } },
      { task_id: "t2", grader: { kind: "exact_match", expected: "ok" } },
    ],
  };
}

/** Reports `success` from a caller-supplied flag; nothing here reads a clock. */
function flagRunner(success: boolean, tokens: number) {
  return (task: EvalTask): TaskOutcome => ({
    output: "ok",
    duration_ms: 5,
    metrics: {
      success,
      output_tokens: tokens,
      tool_calls: 2,
      tool_calls_correct: success ? 2 : 0,
      latency_ms: 5,
    },
  });
}

test("a falling success_rate between two runs is REPORTED as a regression", async () => {
  const before = await runSuite(null, compareSuite(), {
    started_at: "2026-01-01T00:00:00.000Z",
    run_id: "run-before",
    runner: flagRunner(true, 10),
  });
  const after = await runSuite(null, compareSuite(), {
    started_at: "2026-02-01T00:00:00.000Z",
    run_id: "run-after",
    runner: flagRunner(false, 10),
  });
  assert.notEqual(before.run_id, after.run_id);

  const diff = compareRuns(before, after, 0);
  assert.equal(diff.before_run_id, "run-before");
  assert.equal(diff.after_run_id, "run-after");
  assert.equal(diff.comparable, true);
  assert.ok(diff.regressions > 0, "success_rate fell 1 -> 0.5 and that must be a regression");
  assert.ok(diff.tasks.length > 0, "per-task rows must be compared");
  for (const task of diff.tasks) {
    assert.ok(REGRESSION_KINDS.includes(task.kind), `unknown task kind ${task.kind}`);
    assert.ok(task.reason.length > 0, `${task.task_id} needs a reason`);
  }
  for (const metric of diff.metrics) {
    assert.ok(METRIC_NAMES.includes(metric.metric));
    assert.ok(REGRESSION_KINDS.includes(metric.kind), `unknown metric kind ${metric.kind}`);
  }
});

test("two IDENTICAL runs regress nothing, so the comparator is not always positive", async () => {
  // Without this arm a comparator that flagged everything would pass the test above.
  const a = await runSuite(null, compareSuite(), { started_at: AT, run_id: "r1", runner: flagRunner(true, 10) });
  const b = await runSuite(null, compareSuite(), { started_at: AT, run_id: "r2", runner: flagRunner(true, 10) });
  const diff = compareRuns(a, b, 0);
  assert.equal(diff.regressions, 0, "identical runs must regress nothing");
  // MEASURED: a metric UNAVAILABLE in either run is UNCOMPARABLE, not UNCHANGED —
  // the comparator refuses to invent a delta for an unmeasured value. So the arm is:
  // every metric is UNCHANGED or UNCOMPARABLE, and the ones measured in BOTH are
  // UNCHANGED while an unmeasured one is UNCOMPARABLE with the reason stated.
  assert.ok(
    diff.metrics.every((m) => m.kind === "UNCHANGED" || m.kind === "UNCOMPARABLE"),
    `unexpected kinds: ${diff.metrics.map((m) => `${m.metric}=${m.kind}`).join(", ")}`,
  );
  assert.equal(diff.metrics.find((m) => m.metric === "latency")?.kind, "UNCHANGED");
  const tokens = diff.metrics.find((m) => m.metric === "context_tokens");
  assert.equal(tokens?.kind, "UNCOMPARABLE", "context_tokens was measured in neither run");
  assert.ok(tokens!.reason.length > 0);
  assert.ok(diff.tasks.every((t) => t.kind === "UNCHANGED"));
});

test("§22's direction is respected: a RISE in latency is a regression, a RISE in success is not", async () => {
  const base = await runSuite(null, compareSuite(), {
    started_at: AT, run_id: "d1",
    runner: (task) => ({ output: "ok", duration_ms: 5, metrics: { success: true, latency_ms: 5 } }),
  });
  const slower = await runSuite(null, compareSuite(), {
    started_at: AT, run_id: "d2",
    runner: (task) => ({ output: "ok", duration_ms: 50, metrics: { success: true, latency_ms: 50 } }),
  });
  const latency = compareRuns(base, slower, 0).metrics.find((m) => m.metric === "latency");
  assert.equal(latency?.kind, "REGRESSION", "latency is lower_is_better in §22");

  const better = await runSuite(null, compareSuite(), {
    started_at: AT, run_id: "d3",
    // MEASURED: `metrics.success: false` alone does NOT move `success_rate`; that
    // metric is the grader's PASS rate, so the verdict has to change. This arm now
    // returns an output the grader rejects.
    runner: (task) => ({ output: "nope", duration_ms: 5, metrics: { success: false, latency_ms: 5 } }),
  });
  const success = compareRuns(base, better, 0).metrics.find((m) => m.metric === "success_rate");
  assert.equal(success?.kind, "REGRESSION", "success_rate is higher_is_better");
});

test("a float wobble inside the tolerance is UNCHANGED, outside it is a REGRESSION", async () => {
  const a = await runSuite(null, compareSuite(), { started_at: AT, run_id: "t1", runner: flagRunner(true, 10) });
  const b = await runSuite(null, compareSuite(), { started_at: AT, run_id: "t2", runner: flagRunner(true, 10) });
  const nudged = {
    ...b,
    scores: b.scores.map((s) => ({ ...s, value: s.value === null ? null : s.value + 1e-9 })),
  };
  // Only MEASURED metrics carry a tolerance question; an UNAVAILABLE one is
  // UNCOMPARABLE in both directions and would drown the arm (measured).
  const isMeasured = (m: { kind: string }): boolean => m.kind !== "UNCOMPARABLE";
  assert.ok(
    compareRuns(a, nudged, 0).metrics.filter(isMeasured).some((m) => m.kind !== "UNCHANGED"),
    "with zero tolerance a 1e-9 move is still a move",
  );
  assert.ok(
    compareRuns(a, nudged, 0).metrics.filter(isMeasured).length > 0,
    "the suite must have measured one metric for this arm to mean anything",
  );
  assert.equal(
    compareRuns(a, nudged, 0.001).metrics.filter(isMeasured).every((m) => m.kind === "UNCHANGED"),
    true,
    "1e-9 is inside a 0.001 tolerance",
  );
});

test("comparing runs of DIFFERENT suites is reported, not silently merged", async () => {
  const other: EvalSuite = {
    suite_id: "other",
    tasks: [{ task_id: "x1", grader: { kind: "exact_match", expected: "ok" } }],
  };
  const a = await runSuite(null, compareSuite(), { started_at: AT, run_id: "s1", runner: flagRunner(true, 10) });
  const b = await runSuite(null, other, { started_at: AT, run_id: "s2", runner: flagRunner(true, 10) });
  const diff = compareRuns(a, b, 0);
  assert.ok(
    diff.comparable === false || diff.notes.length > 0,
    "a suite change is exactly what a regression baseline must refuse to hide",
  );
});

/* ==== 13. §23 DEGRADATION, injected as TESTS ==== */

function assertEvalDbError(raised: unknown, label: string): void {
  assert.ok(raised !== null, `${label}: the failure must NOT be swallowed`);
  assert.equal(
    (raised as { code?: unknown }).code,
    "EVAL_DB_ERROR",
    `${label}: expected EVAL_DB_ERROR, got ${String((raised as { code?: unknown }).code)}`,
  );
  const message = (raised as { message?: unknown }).message;
  assert.equal(typeof message, "string", `${label}: a message is required`);
  assert.ok((message as string).length > 0, `${label}: the message must not be empty`);
  const details = (raised as { details?: Record<string, unknown> }).details ?? {};
  assert.ok(details.operation !== undefined, `${label}: details.operation must name what failed`);
}

test("§23a: a pre-v3 database raises EVAL_DB_ERROR rather than writing nothing quietly", async () => {
  await withFreshDir("eval-nov3", async (dir) => {
    const legacy = new DatabaseSync(join(dir, "legacy.db"));
    try {
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      legacy.exec("INSERT INTO schema_migrations(version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z')");
      assert.equal(isEvalStoreAvailable(legacy), false, "a v1 handle cannot hold an eval run");
      let raised: unknown = null;
      try {
        await runSuite(legacy, compareSuite(), { started_at: AT, run_id: "nov3", runner: flagRunner(true, 10) });
      } catch (error) {
        raised = error;
      }
      assertEvalDbError(raised, "pre-v3 database");
    } finally {
      legacy.close();
    }
  });
});

test("§23b: a CLOSED handle raises EVAL_DB_ERROR, not a bare node:sqlite error", async () => {
  await withFreshDir("eval-closed", async (dir) => {
    const store = freshStore(dir);
    store.close();
    let raised: unknown = null;
    try {
      await runSuite(store.db, compareSuite(), { started_at: AT, run_id: "closed", runner: flagRunner(true, 10) });
    } catch (error) {
      raised = error;
    }
    assertEvalDbError(raised, "closed handle");
  });
});

test("§23c: missing executor / judge degrade the RUN, they do not raise", async () => {
  const withExecutors: EvalSuite = {
    suite_id: "missing-deps",
    tasks: [
      { task_id: "needs-runner", grader: { kind: "test_result", command: "npm" } },
      { task_id: "needs-judge", grader: { kind: "llm_judge", criterion: "is it right?" } },
    ],
  };
  // No `executor` and no `judge` in the options: the honest degraded outcome.
  const run = await runSuite(null, withExecutors, {
    started_at: AT,
    run_id: "degraded-1",
    runner: () => ({ output: "x", metrics: { success: true } }),
  });
  assert.equal(run.status, "degraded");
  assert.equal(run.degraded, true);
  assert.equal(run.unscorable_tasks, 2);
  assert.equal(run.results.filter((r) => r.verdict === "UNSCORABLE").length, 2);
  for (const result of run.results) {
    assert.equal(result.score, null, "a task that could not run must not score 0");
  }
  // The suite still measured what it could.
  const success = run.scores.find((s) => s.metric === "success_rate");
  // MEASURED: WRONG in the arm above. Nothing here was graded, so `success_rate` --
  // the grader's PASS rate -- has no denominator. It is UNAVAILABLE, never 0. This is
  // the whole point of §23: a degraded run REPORTS what it could not measure.
  assert.equal(success?.available, false);
  assert.equal(success?.value, null);
  assert.ok(
    (success?.reason ?? "").length > 0,
    "an UNAVAILABLE metric must say why it could not be measured",
  );
});

test("DEFECT-B (INVERTED — the defect is FIXED by migration 4): deleting an eval run CASCADES, it does not orphan rows", async () => {
  // HISTORY — WHAT THIS TEST USED TO ASSERT, AND WHY IT WAS INVERTED
  // -----------------------------------------------------------------
  // Verbatim old title:
  //   "DEFECT-B: eval_results/eval_scores have NO foreign key, so deleting a run
  //    orphans rows"
  // Verbatim old body (it asserted the defect SURVIVED):
  //   test("DEFECT-B: eval_results/eval_scores have NO foreign key, so deleting a run orphans rows", async () => {
  //     // Measured here rather than asserted from a comment. This is a defect in
  //     // `src/core/migrate-v3.ts` (out of my scope to change) and it is REPORTED, not
  //     // worked around: `harness.ts` deletes nothing, so nothing here hides behind it.
  //     await withFreshDir("eval-orphan", async (dir) => {
  //       const store = freshStore(dir);
  //       try {
  //         await runSuite(store.db, compareSuite(), {
  //           started_at: AT,
  //           run_id: "doomed",
  //           runner: flagRunner(true, 10),
  //         });
  //         assert.ok(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results WHERE run_id = 'doomed'") > 0);
  //         store.db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("doomed");
  //         assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_runs WHERE run_id = 'doomed'"), 0);
  //         assert.ok(
  //           rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results WHERE run_id = 'doomed'") > 0,
  //           "DEFECT-B reproduced: the child rows survived their parent",
  //         );
  //         assert.ok(
  //           rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_scores WHERE run_id = 'doomed'") > 0,
  //           "DEFECT-B reproduced for eval_scores too",
  //         );
  //       } finally {
  //         store.close();
  //       }
  //     });
  //   });
  //
  // That old assertion was a DELIBERATE tripwire pinning a real defect in
  // `src/core/migrate-v3.ts`: both child tables declared no foreign key to
  // `eval_runs`, so the parent DELETE left every result and score row behind,
  // and `PRAGMA foreign_key_check` reported those orphans as clean.
  //
  // It has now fired, because the fix landed: `MIGRATION_V4` rebuilds both tables
  // with `REFERENCES eval_runs(run_id) ON DELETE CASCADE`. The old assertion is
  // kept as REGRESSION INTENT and changed ONLY IN DIRECTION, following the same
  // rule as the NC-b (INVERTED) DEFECT-A tripwire earlier in this file.
  //
  // NOT WEAKENED, AND NOT REPLACED BY A WEAKER PROBE. The measurement is still
  // made through the PRODUCT'S OWN WRITER — `runSuite` -> `persistRun` — so this
  // is not a hand-written INSERT standing in for the harness. Everything the old
  // test did is still done: same `runSuite` call, same `compareSuite()`,
  // same `flagRunner(true, 10)`, same `DELETE FROM eval_runs`, same two
  // `rowCount` readings on the same tables. Only the polarity of the last two
  // flipped from `> 0` to `=== 0`.
  //
  // Two additions keep the inversion from being satisfiable by an empty result:
  //   - the pre-DELETE `> 0` assertions are RETAINED, so "children cascaded to 0"
  //     can never be satisfied by a run that wrote nothing. This is the
  //     clean-by-emptiness trap, and retaining it is the specific weakness the
  //     inverted direction would otherwise have introduced;
  //   - a missing-parent INSERT is asserted to THROW, proving the constraint is
  //     enforced rather than merely present in the schema text.
  // If the FK is ever removed again, THIS TEST MUST GO RED. Deleting, skipping or
  // softening it would remove the guard instead of inverting it.
  //
  // SCOPE: migration idempotency, rollback safety, the orphan-drop reporting
  // channel and the per-connection `PRAGMA foreign_keys` value are owned by
  // `tests/cluster-19-eval-fk.test.ts`. This block owns the harness-level
  // tripwire; it is not a second copy of that suite.
  await withFreshDir("eval-orphan", async (dir) => {
    const store = freshStore(dir);
    try {
      await runSuite(store.db, compareSuite(), {
        started_at: AT,
        run_id: "doomed",
        runner: flagRunner(true, 10),
      });
      // RETAINED FROM THE OLD TEST: the harness really did write child rows, so
      // the zero asserted below is a CASCADE and not an absence of data.
      assert.ok(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results WHERE run_id = 'doomed'") > 0,
        "PRE: the harness wrote result rows, so the post-DELETE zero below cannot be satisfied by emptiness",
      );
      assert.ok(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_scores WHERE run_id = 'doomed'") > 0,
        "PRE: and score rows too",
      );

      // NON-VACUITY: declared is not enforced — a child without a parent is refused.
      assert.throws(
        () =>
          store.db
            .prepare("INSERT INTO eval_results (run_id, task_id, grader, score, passed) VALUES (?, ?, ?, ?, ?)")
            .run("no_such_run", "task_x", "exact_match", 0, 0),
        (error: Error) => /FOREIGN KEY constraint failed/i.test(error.message),
        "the FK must be ENFORCED on this connection, not merely declared",
      );

      store.db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("doomed");

      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_runs WHERE run_id = 'doomed'"), 0);
      // THE INVERSION: the same two readings, now required to be ZERO.
      assert.equal(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results WHERE run_id = 'doomed'"),
        0,
        "REGRESSION — DEFECT-B is BACK: the result rows survived their parent. If this is > 0, the FK is missing or unenforced.",
      );
      assert.equal(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_scores WHERE run_id = 'doomed'"),
        0,
        "REGRESSION — DEFECT-B is BACK for eval_scores: the score rows survived their parent.",
      );
      // The whole table is empty, not merely this run: the cascade reached the
      // children of a parent that is genuinely gone, with no sibling left behind.
      assert.equal(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_results"),
        0,
        "the whole eval_results table is empty, not just this run",
      );
      assert.equal(
        rowCount(store.db, "SELECT COUNT(*) AS n FROM eval_scores"),
        0,
        "…and the whole eval_scores table too",
      );
    } finally {
      store.close();
    }
  });
});

/* ==== 14. §21 request_traces: the round trip ==== */

/** Every §21 count, so no row in this section rests on a "not recorded" default. */
function fullTrace(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: "req-1",
    session_id: "ses_1",
    provider: "openai",
    model: "gpt-x",
    retrieval_candidates: 9,
    selected_memories: 4,
    duplicates_removed: 2,
    conflicts_detected: 1,
    memory_tokens: 120,
    history_tokens: 30,
    tool_tokens: 15,
    total_input_tokens: 165,
    output_tokens: 22,
    cache_status: "PROVIDER_MISS",
    self_consistency_count: 3,
    verification_result: "PASS",
    retry_count: 1,
    latency_ms: 480,
    trace: { stage: "answer", note: "nothing secret here" },
    ...overrides,
  };
}

test("TRACE_COLUMNS is a transcription of the real DDL, compared against PRAGMA", async () => {
  await withFreshDir("trace-columns", async (dir) => {
    const store = freshStore(dir);
    try {
      const info = store.db.prepare("PRAGMA table_info(request_traces)").all() as Array<{ name: string }>;
      const actual = info.map((c) => c.name);
      assert.deepEqual([...TRACE_COLUMNS].sort(), actual.sort(), "a renamed column would hide behind a count");
      // MEASURED: 20 columns, not 21. §21 names 18; the two extras are `trace_json`
      // and `created_at`. §21's `latency` IS this schema's `latency_ms`.
      assert.equal(actual.length, 20, "§21 names 18 fields; the two extras are trace_json and created_at");
      // Negative control on the comparison itself: PRAGMA really returns names.
      assert.ok(actual.includes("request_id") && actual.includes("trace_json"));
    } finally {
      store.close();
    }
  });
});

test("writeTrace -> readTrace round trips every §21 field", async () => {
  await withFreshDir("trace-roundtrip", async (dir) => {
    const store = freshStore(dir);
    try {
      const written = writeTrace(store.db, fullTrace() as never, { now: AT });
      assert.equal(written.request_id, "req-1");
      assert.equal(written.created_at, AT, "the injected stamp is stored, not a re-read clock");

      const back = readTrace(store.db, "req-1");
      assert.ok(back !== null);
      assert.equal(back.session_id, "ses_1");
      assert.equal(back.provider, "openai");
      assert.equal(back.model, "gpt-x");
      assert.equal(back.retrieval_candidates, 9);
      assert.equal(back.selected_memories, 4);
      assert.equal(back.duplicates_removed, 2);
      assert.equal(back.conflicts_detected, 1);
      assert.equal(back.memory_tokens, 120);
      assert.equal(back.history_tokens, 30);
      assert.equal(back.tool_tokens, 15);
      assert.equal(back.total_input_tokens, 165);
      assert.equal(back.output_tokens, 22);
      assert.equal(back.cache_status, "PROVIDER_MISS");
      assert.equal(back.self_consistency_count, 3);
      assert.equal(back.verification_result, "PASS");
      assert.equal(back.retry_count, 1);
      assert.equal(back.latency_ms, 480);
      assert.equal(readTrace(store.db, "req-missing"), null);
    } finally {
      store.close();
    }
  });
});

test("token provenance travels inside trace_json, not lost in a bare integer", async () => {
  await withFreshDir("trace-tokens", async (dir) => {
    const store = freshStore(dir);
    try {
      // Numbers = caller-measured; strings = estimated in-process by the tokenizer.
      writeTrace(store.db, fullTrace({ request_id: "req-num" }) as never, { now: AT });
      writeTrace(store.db, fullTrace({ request_id: "req-est", memory_tokens: "a memory packet" }) as never, {
        now: AT,
      });
      const numeric = readTrace(store.db, "req-num")!.trace_json;
      const estimated = readTrace(store.db, "req-est")!.trace_json;
      assert.notEqual(numeric, estimated, "an estimate must be distinguishable from a measurement");
      assert.equal(TOKEN_METHODS.length, 2, "estimated vs supplied, and nothing else");
      // DEFECT-C: the envelope used to go through the caller's key-aware redaction
      // pass, and `isSecretKey("token_method")` matches `token` at the `_` boundary
      // in `SECRET_KEYS`, so the provenance became `<redacted>`. Fixed by composing
      // the envelope AROUND the sanitized payload; this assertion holds the fix.
      assert.ok(
        numeric.includes("supplied-by-caller"),
        `provenance must be readable; got: ${numeric.slice(0, 300)}`,
      );
      assert.ok(!numeric.includes("<redacted>"), "this row holds no credential");
    } finally {
      store.close();
    }
  });
});

test("VALIDATE, NEVER COERCE: a bad enum, a bad count and an impossible total are REFUSED", async () => {
  await withFreshDir("trace-refusals", async (dir) => {
    const store = freshStore(dir);
    try {
      const refuseWith = (label: string, overrides: Record<string, unknown>) => {
        assert.throws(
          () => writeTrace(store.db, fullTrace({ request_id: `req-${label}`, ...overrides }) as never, { now: AT }),
          (error: unknown) => {
            assert.equal(
              (error as { code?: unknown }).code,
              "TRACE_FIELD_INVALID",
              `${label}: expected a typed refusal, got ${String((error as { code?: unknown }).code)}`,
            );
            return true;
          },
          `${label} must be refused, not coerced into a default`,
        );
      };

      refuseWith("bad-cache", { cache_status: "PROVIDER_MAYBE" });
      refuseWith("bad-verification", { verification_result: "PROBABLY" });
      refuseWith("negative-count", { selected_memories: -1 });
      refuseWith("fractional-count", { retry_count: 1.5 });
      refuseWith("nan-count", { latency_ms: Number.NaN });
      refuseWith("impossible-total", { memory_tokens: 1000, total_input_tokens: 10 });
      refuseWith("blank-request-id", { request_id: "   " });
      refuseWith("self-consistency-zero", { self_consistency_count: 0 });

      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM request_traces"), 0, "no refusal may write");
    } finally {
      store.close();
    }
  });
});

/* ==== 15. "not run" must be expressible, and must not collapse into zero ==== */

test("cache_status can express a LOCAL identity with no provider cache", async () => {
  assert.ok(
    CACHE_STATUSES.includes(LOCAL_IDENTITY_CACHE_STATUS),
    "§13/§25: a locally computed cache identity is NOT a provider hit, and the vocabulary must say so",
  );
  assert.equal(isCacheStatus(LOCAL_IDENTITY_CACHE_STATUS), true);
  assert.equal(LOCAL_IDENTITY_CACHE_STATUS, "LOCAL_IDENTITY_ONLY");
  assert.equal(isCacheStatus("LOCAL_IDENTITY"), false);
  assert.equal(isCacheStatus("HIT"), false);
  assert.equal(isCacheStatus(42), false);
  assert.ok(Object.isFrozen(CACHE_STATUSES));
});

test("verification_result can say NOT_RUN, and self_consistency_count null means not run", async () => {
  assert.ok(VERIFICATION_RESULTS.includes("NOT_RUN" as never), "an absent verification must be nameable");
  assert.equal(isVerificationResult("NOT_RUN"), true);
  assert.equal(isVerificationResult("MAYBE"), false);
  assert.equal(isVerificationResult(null), false);
  assert.ok(Object.isFrozen(VERIFICATION_RESULTS));

  await withFreshDir("trace-notrun", async (dir) => {
    const store = freshStore(dir);
    try {
      const row = writeTrace(
        store.db,
        fullTrace({
          request_id: "req-notrun",
          verification_result: undefined,
          self_consistency_count: null,
          cache_status: LOCAL_IDENTITY_CACHE_STATUS,
        }) as never,
        { now: AT },
      );
      assert.equal(row.verification_result, "NOT_RUN", "absent verification is NOT_RUN, not PASS");
      assert.equal(row.self_consistency_count, null, "null, not 0-for-unmeasured");
      const bag = JSON.parse(row.trace_json) as Record<string, unknown>;
      assert.ok(
        JSON.stringify(bag).includes("NOT_RUN"),
        "a reader of trace_json ALONE must still be able to tell NOT_RUN from a measured PASS",
      );
    } finally {
      store.close();
    }
  });
});

test("PROVIDER_HIT without evidence is REFUSED; with evidence it is accepted", async () => {
  await withFreshDir("trace-providerhit", async (dir) => {
    const store = freshStore(dir);
    try {
      assert.throws(
        () => writeTrace(store.db, fullTrace({ request_id: "req-bare-hit", cache_status: "PROVIDER_HIT" }) as never, {
          now: AT,
        }),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "TRACE_FIELD_INVALID");
          return true;
        },
        "a provider cache claim with nothing behind it is indistinguishable from a mislabelled local digest",
      );
      const ok = writeTrace(
        store.db,
        fullTrace({
          request_id: "req-evidenced-hit",
          cache_status: "PROVIDER_HIT",
          cache_evidence: "provider response reported cached=true for prompt prefix p_abc",
        }) as never,
        { now: AT },
      );
      assert.equal(ok.cache_status, "PROVIDER_HIT");
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM request_traces"), 1);
    } finally {
      store.close();
    }
  });
});

/* ==== 3. IN-PROCESS GRADERS ==== */

const NO_DEPS: { executor?: undefined; judge?: undefined } = {};

test("exact_match: PASS on equality, FAIL on inequality, score 1 vs 0", async () => {
  const spec: GraderSpec = { kind: "exact_match", expected: "42" };
  const pass = await grade(spec, { output: "42" });
  assert.equal(pass.grader, "exact_match");
  assert.equal(pass.verdict, "PASS");
  assert.equal(pass.score, 1);
  assert.ok(pass.evidence.length > 0, "a PASS must carry evidence, not only a verdict");
  const fail = await grade(spec, { output: "43" });
  assert.equal(fail.verdict, "FAIL");
  assert.equal(fail.score, 0);
});

test("exact_match: ignore_case and trim are opt-in, and off by default", async () => {
  const spec: GraderSpec = { kind: "exact_match", expected: "Hello" };
  assert.equal((await grade(spec, { output: "hello" })).verdict, "FAIL");
  assert.equal((await grade(spec, { output: " Hello " })).verdict, "FAIL");
  const ci: GraderSpec = { kind: "exact_match", expected: "Hello", ignore_case: true };
  assert.equal((await grade(ci, { output: "hELLO" })).verdict, "PASS");
  const tr: GraderSpec = { kind: "exact_match", expected: "Hello", trim: true };
  assert.equal((await grade(tr, { output: "  Hello \n" })).verdict, "PASS");
  const both: GraderSpec = { kind: "exact_match", expected: "Hello", ignore_case: true, trim: true };
  assert.equal((await grade(both, { output: "  hELLO  " })).verdict, "PASS");
});

test("regex: PASS on match, FAIL on no match, and no lastIndex leaks between calls", async () => {
  const spec: GraderSpec = { kind: "regex", pattern: "^ok:\\s*(\\d+)$", flags: "g" };
  const first = await grade(spec, { output: "ok: 17" });
  assert.equal(first.verdict, "PASS");
  assert.equal(first.score, 1);
  assert.equal(
    (await grade(spec, { output: "ok: 17" })).verdict,
    "PASS",
    "a /g pattern must not leak lastIndex between calls",
  );
  const miss = await grade(spec, { output: "ok: seventeen" });
  assert.equal(miss.verdict, "FAIL");
  assert.equal(miss.score, 0);
});

test("regex: a pattern that will not compile is UNSCORABLE, not FAIL", async () => {
  const broken = await grade({ kind: "regex", pattern: "([unclosed" }, { output: "x" });
  assert.equal(broken.verdict, "UNSCORABLE", "no matcher could be built, so nothing was measured");
  assert.equal(broken.score, null, "UNSCORABLE must never carry a number");
  const badFlags = await grade({ kind: "regex", pattern: "a", flags: "zz" }, { output: "a" });
  assert.equal(badFlags.verdict, "UNSCORABLE");
  assert.equal(badFlags.score, null);
});

test("json_schema: PASS/FAIL in process, reusing verify.ts's MiniSchema subset", async () => {
  // MEASURED: verify.ts's `JsonSchemaType` is object|array|string|number|boolean|null --
  // there is NO `integer`. Writing one would place the keyword outside the enforced
  // subset and make this grade `degraded`, so the test below would be asserting
  // PARTIAL enforcement while claiming a clean PASS.
  const schema = {
    type: "object" as const,
    properties: { answer: { type: "string" as const }, n: { type: "number" as const } },
    required: ["answer", "n"],
  };
  const ok = await grade({ kind: "json_schema", schema }, { output: { answer: "yes", n: 3 } });
  assert.equal(ok.grader, "json_schema");
  assert.equal(ok.verdict, "PASS");
  assert.equal(ok.degraded, false, "every keyword here is inside the subset verify.ts enforces");
  assert.equal(
    (await grade({ kind: "json_schema", schema }, { output: { answer: "yes", n: "three" } })).verdict,
    "FAIL",
    "a number property handed a string is a violation",
  );
  assert.equal(
    (await grade({ kind: "json_schema", schema }, { output: { answer: "yes" } })).verdict,
    "FAIL",
    "a missing required key is a violation",
  );
  const notJson = await grade({ kind: "json_schema", schema }, { output: "{\"answer\":\"yes\"}" });
  assert.equal(
    notJson.verdict,
    "FAIL",
    "that output PARSES as JSON, then misses the required `n`: a violation is a FAIL",
  );
  assert.equal(notJson.score, 0, "a measured FAIL carries a number; only UNSCORABLE is null");
  const unparseable = await grade({ kind: "json_schema", schema }, { output: "not json at all" });
  assert.equal(
    unparseable.verdict,
    "FAIL",
    "an output that will not parse cannot satisfy a schema, and that IS a measured failure",
  );
  assert.equal(unparseable.score, 0);
  assert.equal(
    (await grade({ kind: "json_schema", schema }, {})).verdict,
    "UNSCORABLE",
    "no output at all is nothing to validate: UNSCORABLE, not FAIL",
  );
  assert.equal((await grade({ kind: "json_schema", schema }, {})).score, null);
});

test("the three in-process graders need NO executor and NO judge", async () => {
  // If any of them reached for a dependency, the verdict would be UNSCORABLE here.
  const deps = { ...NO_DEPS, output: "ok: 1" };
  assert.equal((await grade({ kind: "regex", pattern: "^ok:" }, deps)).verdict, "PASS");
  assert.equal((await grade({ kind: "exact_match", expected: "ok: 1" }, deps)).verdict, "PASS");
  // MEASURED: `deps.output` is the raw string "ok: 1", and `json_schema` FIRST tries
  // to JSON.parse it. A JSON-parsing grader therefore needs a JSON-PARSEABLE output;
  // this arm used to claim PASS over a string that would have FAILED.
  const jsonDeps = { ...NO_DEPS, output: JSON.stringify("ok: 1") };
  assert.equal(
    (await grade({ kind: "json_schema", schema: { type: "string" } }, jsonDeps)).verdict,
    "PASS",
    "a JSON string literal validates against type: string, in process",
  );
  assert.equal(
    (await grade({ kind: "json_schema", schema: { type: "string" } }, deps)).verdict,
    "FAIL",
    "the SAME grader over a non-JSON output is a measured FAIL, not an UNSCORABLE",
  );
});

/* ==== 16. SECURITY: a planted secret must reach NO written column ==== */

import { redactCredentials, SECRET_KEYS } from "../src/core/telemetry.ts";

/** A unique, greppable token. If this appears anywhere in the row, redaction failed. */
const SECRET = "ZZPLANTED-9f3a1c7e-SECRET-do-not-store";

/**
 * Every free-text field of `RequestTraceInput`, each carrying the secret in a shape a
 * CREDENTIAL FILTER is meant to catch.
 *
 * The shapes differ per field on purpose, because there are three detectors and each
 * catches a different one: `key=value` / `key: value` (telemetry's KEY_VALUE_PATTERN),
 * `Bearer <x>` (its BEARER pattern), and a bare JSON key named after a credential
 * (trace.ts's own key-aware pass, which exists precisely because telemetry's pattern
 * cannot see a JSON shape). `trace` also nests the secret three levels deep and inside
 * an array, because a pass that only walked the top level would pass every other test
 * in this file.
 *
 * NOT CLAIMED: that these columns scrub ARBITRARY text. A column here is a credential
 * filter, not a universal secret detector -- `redactCredentials("opaque-1234")` returns
 * that string unchanged. The boundary test below measures that instead of implying it
 * away, so this file cannot be read as "trace.ts removes any secret".
 */
function plantedTrace(): Record<string, unknown> {
  return fullTrace({
    request_id: "req-secret",
    session_id: `ses_1 authorization: Bearer ${SECRET}`,
    provider: `openai api_key=${SECRET}`,
    model: `gpt token=${SECRET}`,
    cache_status: "PROVIDER_MISS",
    cache_evidence: `observed in provider response password=${SECRET}`,
    trace: {
      note: `plain text Bearer ${SECRET}`,
      api_key: SECRET,
      nested: { deeper: { authorization: `Bearer ${SECRET}` } },
      list: [`first ${SECRET}`, { password: SECRET }],
      url: `https://example.invalid/?token=${SECRET}`,
    },
  });
}

/** Read the RAW row: the writer returning a redacted object says nothing about the row. */
function rawRow(store: { prepare(sql: string): { get(...a: never[]): unknown } }, requestId: string) {
  const row = store
    .prepare("SELECT * FROM request_traces WHERE request_id = ?")
    .get(requestId) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, `no raw row for ${requestId}`);
  return row;
}

test("SECURITY: the planted secret appears in NO column of the written row", async () => {
  await withFreshDir("trace-secret", async (dir) => {
    const store = freshStore(dir);
    try {
      writeTrace(store.db, plantedTrace() as never, { now: AT });
      const row = rawRow(store.db, "req-secret");
      const offenders = Object.entries(row).filter(([, value]) =>
        typeof value === "string" && value.includes(SECRET),
      );
      assert.deepEqual(
        offenders.map(([column]) => column),
        [],
        `the secret survived into: ${offenders.map(([c, v]) => `${c}=${String(v).slice(0, 120)}`).join(", ")}`,
      );
      // The whole row, serialised, must be clean — a column holding a JSON blob
      // could hide the secret from a per-column string check alone.
      assert.ok(!JSON.stringify(row).includes(SECRET), "the secret is somewhere in the row");
      assert.equal(Object.keys(row).length, 20, "every column was inspected");
    } finally {
      store.close();
    }
  });
});

test("NC-a: `redactCredentials` DOES catch the key=value shape (the detector is not inert)", async () => {
  // Negative control for the security test above. If the helper could not redact
  // anything, the planted-secret test would pass for the wrong reason.
  const redacted = redactCredentials(`Authorization: Bearer ${SECRET}`);
  assert.ok(!redacted.includes(SECRET), `key=value shape leaked: ${redacted}`);
  assert.ok(redacted.length > 0, "redaction must replace, not delete the whole string");
  assert.ok(SECRET_KEYS.includes("api_key"), "api_key is a known secret key in this repository");
});

test("NC-b (INVERTED): `redactCredentials` DOES catch the JSON shape — the DEFECT-A tripwire is retired", async () => {
  // HISTORY — WHAT THIS TEST USED TO ASSERT, AND WHY IT WAS INVERTED
  // -----------------------------------------------------------------
  // Verbatim old title:
  //   "NC-b: MEASURED DEFECT-A — `redactCredentials` does NOT catch the JSON shape"
  // Verbatim old body (it asserted the LEAK SURVIVED):
  //   const jsonShaped = JSON.stringify({ api_key: SECRET });
  //   const redacted = redactCredentials(jsonShaped);
  //   assert.ok(
  //     redacted.includes(SECRET),
  //     `DEFECT-A no longer reproduces — telemetry.ts was fixed; re-check trace.ts's own pass: ${redacted}`,
  //   );
  //
  // That old assertion was a DELIBERATE TRIPWIRE, not a mistake. A `"` sat between the
  // JSON key and its `:`, so `KEY_VALUE_PATTERN` (`\s*[:=]\s*`) could not match
  // `{"api_key":"<secret>"}` and the input came back byte-identical. Pinning the defect
  // was the point: the old comment said a future fix to telemetry.ts "shows up as a
  // failure of THIS test". It has now fired, because that fix has landed —
  // `redactCredentials` runs a structural JSON pass (`redactJsonCredentials`) ahead of
  // the text rules and rewrites the member by KEY instead of by pattern.
  //
  // The governing rule when a bug-fix changes correct behaviour: the old assertion is
  // kept as REGRESSION INTENT and changed ONLY IN DIRECTION. So the probe input below is
  // byte-identical to the old one and the assertion is the same statement negated. The
  // test stays in the suite, and its standing job is now the opposite tripwire: if
  // `telemetry.ts` ever leaks a JSON credential again, THIS TEST MUST GO RED. Deleting,
  // skipping or softening it would remove the guard instead of inverting it.
  //
  // NOT merely negated, either. `!redacted.includes(SECRET)` is ALSO satisfied by a
  // redactor that returns "" or destroys the payload, so the assertions below pin that
  // the KEY survives and that the exported `<redacted>` marker is what replaced the
  // value. That is the difference between a guard and a tautology.
  //
  // SCOPE, so this block is not over-read: the BREADTH of the JSON path (every key
  // spelling, arrays, nesting, non-string values, malformed JSON, prose-embedded
  // fragments, idempotence) is owned by `tests/cluster-16-redaction.test.ts`, the
  // dedicated regression suite for that fix. This block owns the negative-control slot
  // in the trace SECURITY section above and covers ONE shape; it is not a second copy
  // of that suite.
  const jsonShaped = JSON.stringify({ api_key: SECRET });
  const redacted = redactCredentials(jsonShaped);

  // THE INVERSION: the JSON shape is redacted, not leaked. Same statement as the old
  // tripwire, negated — and still a live guard, not a historical note.
  assert.ok(
    !redacted.includes(SECRET),
    `REGRESSION — telemetry.ts leaks a JSON credential again (DEFECT-A is back): ${redacted}`,
  );
  // NON-VACUITY 1: the KEY survives, so this is a redaction and not a deletion.
  assert.ok(
    redacted.includes("api_key"),
    `the key was dropped instead of the value: ${redacted}`,
  );
  // NON-VACUITY 2: the value became the marker, so something demonstrably happened.
  assert.ok(
    redacted.includes("<redacted>"),
    `no replacement marker in the output: ${redacted}`,
  );
  // STRUCTURE: still the JSON object it started as, member intact, value replaced. A
  // redactor that blanked or mangled the payload passes none of the three checks above
  // as a matter of proof rather than by accident, and cannot satisfy this one.
  const member = (JSON.parse(redacted) as Record<string, unknown>)["api_key"];
  assert.equal(
    member,
    "<redacted>",
    `api_key must survive AS the marker, not be dropped or mangled: ${redacted}`,
  );
});

test("MEASURED BOUNDARY: these columns are a CREDENTIAL filter, not a secret scrubber", async () => {
  // NC-a above proves the detector FIRES. This proves the LIMIT of what it claims, so
  // the planted-secret test is not read as "trace.ts removes any secret whatsoever".
  const opaque = "opaque-value-1234";
  assert.equal(
    redactCredentials(opaque),
    opaque,
    "an opaque token carries no credential shape, so a credential filter must leave it",
  );
  await withFreshDir("trace-opaque", async (dir) => {
    const store = freshStore(dir);
    try {
      writeTrace(
        store.db,
        fullTrace({ request_id: "req-opaque", provider: opaque, model: opaque }) as never,
        { now: AT },
      );
      const row = rawRow(store.db, "req-opaque");
      assert.equal(row.provider, opaque, "not credential-shaped, so it is stored verbatim");
      assert.equal(row.model, opaque);
      assert.ok(!SECRET_KEYS.includes("provider"), "provider is not a credential key here");
    } finally {
      store.close();
    }
  });
});

test("trace.ts's own key-aware pass closes DEFECT-A for trace_json", async () => {
  await withFreshDir("trace-secret-json", async (dir) => {
    const store = freshStore(dir);
    try {
      writeTrace(store.db, plantedTrace() as never, { now: AT });
      const json = readTrace(store.db, "req-secret")!.trace_json;
      // CORRECTED PREMISE — THE MESSAGE BELOW IS STALE, THE ASSERTION IS NOT
      // ------------------------------------------------------------------
      // The message string passed to this `assert.ok` still reads "trace_json must be
      // clean even though redactCredentials alone is not". That clause is now FALSE and
      // is retained only because the assertion itself is out of scope for a docs-only
      // correction. Reality, since DEFECT-A was fixed in `src/core/telemetry.ts`:
      // `redactCredentials` NOW handles the JSON shape by itself. The INDEPENDENCE this
      // test used to claim — that `trace.ts` was clean ONLY because of its own key-aware
      // pass, with the shared helper unable to cope — NO LONGER HOLDS.
      //
      // CONSEQUENCE, MEASURED BY MUTATION: that independence is NO LONGER LOAD-BEARING.
      // Deliberately re-introducing the leak in `telemetry.ts` left this test GREEN,
      // because `trace.ts` re-redacts independently on the way in. So this test must NOT
      // be cited as evidence that `trace.ts` alone defends `trace_json`; it passes because
      // the payload is redacted at least once, not because the helper is incapable.
      // The live guard for the shared helper is NC-b (INVERTED) in this same file.
      assert.ok(!json.includes(SECRET), "trace_json must be clean even though redactCredentials alone is not");
      assert.ok(json.length > 0, "the payload was redacted, not dropped entirely");
      assert.ok(json.includes("req-secret") || json.includes("trace"), "the non-secret part survives");
    } finally {
      store.close();
    }
  });
});

/* ==== 17. trimTraces mirrors trimTelemetry ==== */

test("trimTraces keeps the NEWEST rows and reports how many it removed", async () => {
  await withFreshDir("trace-trim", async (dir) => {
    const store = freshStore(dir);
    try {
      // `request_traces` has no autoincrement column, so "newest" is expressed
      // through the caller-supplied `created_at` — every stamp is injected here.
      for (let i = 1; i <= 10; i++) {
        const at = `2026-01-${String(i).padStart(2, "0")}T00:00:00.000Z`;
        writeTrace(store.db, fullTrace({ request_id: `req-${String(i).padStart(2, "0")}` }) as never, { now: at });
      }
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM request_traces"), 10);
      assert.equal(trimTraces(store.db, 4), 6, "trim must REPORT how many rows it removed");
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM request_traces"), 4);
      const kept = (
        store.db.prepare("SELECT request_id FROM request_traces ORDER BY request_id").all() as Array<{
          request_id: string;
        }>
      ).map((r) => r.request_id);
      assert.deepEqual(kept, ["req-07", "req-08", "req-09", "req-10"], "the newest four survive");
    } finally {
      store.close();
    }
  });
});

test("trimTraces is idempotent, and keeping MORE than exist removes nothing", async () => {
  await withFreshDir("trace-trim-2", async (dir) => {
    const store = freshStore(dir);
    try {
      writeTrace(store.db, fullTrace({ request_id: "only" }) as never, { now: AT });
      assert.equal(trimTraces(store.db, 50), 0, "nothing to remove");
      // `keep` is CLAMPED to a minimum of 1 (see trimTraces' header). `LIMIT 0` plus
      // `NOT IN ()` is an empty predicate, which would delete the WHOLE table -- the
      // opposite of "keep nothing". So keep=0 keeps one row and removes none, and the
      // count it reports is what actually happened rather than what was asked for.
      assert.equal(trimTraces(store.db, 0), 0, "keep 0 is clamped to 1, so nothing is removed");
      assert.equal(rowCount(store.db, "SELECT COUNT(*) AS n FROM request_traces"), 1);
      assert.equal(trimTraces(store.db, 0), 0, "a second trim on an empty table removes nothing");
    } finally {
      store.close();
    }
  });
});

test("§23: on a pre-v3 handle writeTrace and trimTraces raise TRACE_DB_ERROR, not a bare error", async () => {
  await withFreshDir("trace-nov3", async (dir) => {
    const legacy = new DatabaseSync(join(dir, "legacy.db"));
    try {
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      legacy.exec("INSERT INTO schema_migrations(version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z')");
      assert.equal(isTraceStoreAvailable(legacy), false);
      for (const [label, call] of [
        ["trimTraces", (): unknown => trimTraces(legacy, 1)],
        ["writeTrace", (): unknown => writeTrace(legacy, fullTrace() as never, { now: AT })],
      ] as Array<[string, () => unknown]>) {
        assert.throws(
          call,
          (error: unknown) => {
            assert.equal(
              (error as { code?: unknown }).code,
              "TRACE_DB_ERROR",
              `${label} must raise a project error code`,
            );
            return true;
          },
          `${label} must not leak a raw node:sqlite error`,
        );
      }
    } finally {
      legacy.close();
    }
  });
});

/* ==== 18. HARD RULES (SPEC §5) — checked by grep, and the greps can fail ==== */

/**
 * Every rule below is a claim about ABSENCE, which no runtime test in this file can
 * reach: a code path that exists but is never exercised is invisible to a test suite,
 * and a suite that passed would not prove the path is absent. So each rule is checked
 * against the file text, and each check is paired with a POSITIVE CONTROL — a needle
 * the same matcher is proven to find — because a grep that cannot match anything would
 * otherwise pass silently.
 */
function assertAbsent(source: string, label: string, needles: readonly string[]): void {
  for (const needle of needles) {
    assert.ok(
      !source.includes(needle),
      `${label}: executable code must not contain ${JSON.stringify(needle)}`,
    );
  }
}

/**
 * Positive control for `codeOnly`, so "the needle is absent" cannot be an artefact
 * of a blanker that blanks everything. Returns the same string a rule test would
 * search, and demands that a real identifier IS still visible in it.
 */
function codeOf(path: string): string {
  const code = codeOnly(readSource(path));
  assert.ok(code.length === readSource(path).length, `${path}: blanking must preserve length`);
  assert.ok(code.includes("export function"), `${path}: the blanker erased the whole file`);
  assert.ok(!code.includes("*/"), `${path}: block comments survived the blanker`);
  return code;
}

test("SPEC §5: no process is ever spawned by the three files", () => {
  const needles = ["node:child_process", "child_process", "spawnSync", "execFile", "execSync", "spawn("];
  for (const path of [GRADERS_PATH, HARNESS_PATH, TRACE_PATH]) {
    assertAbsent(codeOf(path), path, needles);
  }
  // POSITIVE CONTROL, on this very repository: `graders.ts` DOES mention
  // `node:child_process` - in a comment saying there is none. A raw-text grep
  // therefore FAILS on the file that satisfies the rule, which is exactly the
  // mistake this control exists to make impossible.
  assert.ok(
    readSource(GRADERS_PATH).includes("node:child_process"),
    "POSITIVE CONTROL: the needle really is present in the raw text",
  );
  assert.ok(
    !codeOf(GRADERS_PATH).includes("node:child_process"),
    "and codeOnly removes exactly the prose that mentions it",
  );
});

test("SPEC §5: no socket and no network client in the three files", () => {
  const needles = ["node:http", "node:https", "node:net", "node:dgram", "node:tls", " fetch(", "undici"];
  for (const path of [GRADERS_PATH, HARNESS_PATH, TRACE_PATH]) {
    assertAbsent(codeOf(path), path, needles);
  }
});

test("SPEC §5: no new dependency — only `node:` builtins and relative paths are imported", () => {
  const pkg = JSON.parse(readSource(join(ROOT, "package.json"))) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(
    Object.keys(pkg.dependencies ?? {}).length,
    0,
    "this project ships zero runtime dependencies, so any bare import would be a new dep",
  );
  for (const path of [GRADERS_PATH, HARNESS_PATH, TRACE_PATH]) {
    // Raw source, but anchored to a line that really begins an `import`. `codeOf`
    // is not usable here: the blanker removes string LITERALS, so the specifier
    // itself would be gone, and the rule is about the specifier.
    const specifiers = [...readSource(path).matchAll(/^[ \t]*import[^\n]*?from[ \t]+"([^"]+)"/gm)].map(
      (m) => m[1] as string,
    );
    assert.ok(specifiers.length > 0, `${path}: the matcher found no imports at all`);
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith("node:") || specifier.startsWith("."),
        `${path}: bare import ${JSON.stringify(specifier)} is a dependency this project lacks`,
      );
    }
  }
});

test("hard rule: src/core/** never imports src/cluster/**", () => {
  const coreDir = join(ROOT, "src", "core");
  const offenders: string[] = [];
  for (const name of ["store.ts", "telemetry.ts", "migrate-v3.ts", "cluster-meta.ts", "records.ts"]) {
    if (/from\s+"[^"]*cluster\//.test(readSource(join(coreDir, name)))) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `src/core must not depend on src/cluster: ${offenders.join(", ")}`);
  // Positive control: the same regex DOES fire on a known cluster-side import.
  assert.ok(/from\s+"[^"]*cluster\//.test(readSource(TRACE_PATH)) || /from\s+"\.\.\/core\//.test(readSource(TRACE_PATH)),
    "the matcher can see a cross-tree import when one exists");
});

test("hard rule: the vocabulary is reused, never reimplemented", () => {
  const graders = readSource(GRADERS_PATH);
  assert.ok(
    graders.includes("../verify.ts") || graders.includes("validateAgainstSchema"),
    "graders.ts must reuse verify.ts's MiniSchema subset rather than declare a second dialect",
  );
  const trace = codeOf(TRACE_PATH);
  assert.ok(trace.includes("redactCredentials"), "trace.ts must reuse telemetry.ts's redaction");
  assert.ok(
    // `codeOf` blanked comments AND string literals, so this is a claim about the
    // EXECUTABLE text: `search_telemetry` appears only in PROSE in trace.ts, which
    // is exactly why a raw-text grep was the wrong instrument for this rule.
    !trace.includes("search_telemetry"),
    "trace.ts must not touch the search_telemetry surface; §21 is a separate, broader one",
  );
  assert.ok(TRACE_JSON_MAX_CHARS > 0, "the trace_json ceiling is a real number, not 0");
});

/* ==== 4. EXECUTOR-BACKED GRADERS ==== */

/**
 * A recording executor: returns a canned `ExecutorResult` and remembers every
 * invocation. That memory is how "the grader asked for the right command" is
 * proved — an assertion about a process that never ran would be worthless, and it
 * is also why nothing here may be described as spawning anything.
 */
function recordingExecutor(result: { exit_code?: number; stdout?: string; stderr?: string }) {
  const seen: GraderInvocation[] = [];
  const executor = async (invocation: GraderInvocation) => {
    seen.push(invocation);
    return result;
  };
  return { executor, seen };
}

test("test_result: exit code decides, and the command reaches the injected executor", async () => {
  const { executor, seen } = recordingExecutor({ exit_code: 0, stdout: "1 passing" });
  const pass = await grade(
    { kind: "test_result", command: "npm", args: ["test"], expect_exit_code: 0 },
    { executor },
  );
  assert.equal(pass.grader, "test_result");
  assert.equal(pass.verdict, "PASS");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, "npm");
  assert.deepEqual([...(seen[0].args as readonly string[])], ["test"]);
  assert.equal(seen[0].expect_exit_code, 0);

  const { executor: bad } = recordingExecutor({ exit_code: 1, stdout: "1 failing" });
  const fail = await grade({ kind: "test_result", command: "npm" }, { executor: bad });
  assert.equal(fail.verdict, "FAIL");
  assert.equal(fail.score, 0);
});

test("test_result: expect_stdout is a second, independent condition", async () => {
  const spec: GraderSpec = { kind: "test_result", command: "t", expect_stdout: "ALL GREEN" };
  const { executor: yes } = recordingExecutor({ exit_code: 0, stdout: "ALL GREEN, 12 tests" });
  assert.equal((await grade(spec, { executor: yes })).verdict, "PASS");
  const { executor: no } = recordingExecutor({ exit_code: 0, stdout: "some failed" });
  const fail = await grade(spec, { executor: no });
  assert.equal(fail.verdict, "FAIL", "exit 0 with the wrong stdout is still a FAIL");
  assert.ok(gradeDetail(fail).length > 0, "the FAIL must say what was observed");
});

test("test_result / compiler_result / custom_script with NO executor are UNSCORABLE", async () => {
  for (const spec of [
    { kind: "test_result", command: "t" },
    { kind: "compiler_result", command: "cc" },
    { kind: "custom_script", command: "s", expect_exit_code: 0 },
  ] as GraderSpec[]) {
    const result = await grade(spec, { ...NO_DEPS });
    assert.equal(result.verdict, "UNSCORABLE", `${spec.kind} without an executor`);
    assert.equal(result.score, null, `${spec.kind} must not score 0 for "not run"`);
  }
});

test("an executor that RETURNS GARBAGE is UNSCORABLE, not FAIL", async () => {
  for (const junk of [{}, { exit_code: "zero" }, { exit_code: Number.NaN }, null, undefined]) {
    const result = await grade(
      { kind: "test_result", command: "t" },
      { executor: (async () => junk) as never },
    );
    assert.equal(result.verdict, "UNSCORABLE", `executor returned ${JSON.stringify(junk)}`);
    assert.equal(result.score, null);
  }
});

test("an executor that THROWS is UNSCORABLE, and `grade` still does not throw", async () => {
  const result = await grade(
    { kind: "test_result", command: "t" },
    {
      executor: () => {
        throw new Error("executor blew up (this string is stored, never executed)");
      },
    },
  );
  assert.equal(result.verdict, "UNSCORABLE");
  assert.equal(result.score, null);
});

test("compiler_result: exit 0 WITH an error diagnostic is FAIL", async () => {
  // The whole difference from `test_result`: a compiler that exits 0 while printing
  // a diagnostic line has not compiled.
  const spec: GraderSpec = { kind: "compiler_result", command: "cc" };
  const { executor: noisy } = recordingExecutor({
    exit_code: 0,
    stdout: "src/a.c:12:5: error: undeclared identifier",
  });
  assert.equal((await grade(spec, { executor: noisy })).verdict, "FAIL");

  const { executor: clean } = recordingExecutor({ exit_code: 0, stdout: "2 warnings generated" });
  assert.equal((await grade(spec, { executor: clean })).verdict, "PASS");

  const { executor: hard } = recordingExecutor({ exit_code: 1, stdout: "src/a.c:1:1: error: x" });
  assert.equal((await grade(spec, { executor: hard })).verdict, "FAIL");
});

test("compiler_result: diagnostic_pattern is overridable, null switches it off", async () => {
  const noisy = { exit_code: 0, stdout: "note: FATAL weirdness" };
  const custom: GraderSpec = { kind: "compiler_result", command: "cc", diagnostic_pattern: "^note: FATAL" };
  const { executor: hit } = recordingExecutor(noisy);
  assert.equal((await grade(custom, { executor: hit })).verdict, "FAIL");

  const off: GraderSpec = { kind: "compiler_result", command: "cc", diagnostic_pattern: null };
  const { executor: same } = recordingExecutor(noisy);
  assert.equal((await grade(off, { executor: same })).verdict, "PASS");

  const broken: GraderSpec = { kind: "compiler_result", command: "cc", diagnostic_pattern: "([bad" };
  const { executor: any } = recordingExecutor(noisy);
  assert.equal((await grade(broken, { executor: any })).verdict, "UNSCORABLE");

  assert.match(DEFAULT_COMPILER_DIAGNOSTIC_PATTERN, /error/, "the default pattern is a real regex");
});

test("custom_script: expect_exit_code is REQUIRED, separating it from test_result", async () => {
  const { executor, seen } = recordingExecutor({ exit_code: 0 });
  const missing = { kind: "custom_script", command: "s" } as unknown as GraderSpec;
  const result = await grade(missing, { executor });
  assert.equal(result.verdict, "UNSCORABLE", "a custom_script with no success condition is not gradeable");
  assert.equal(seen.length, 0, "nothing may be executed for an ungradeable spec");

  const declared: GraderSpec = { kind: "custom_script", command: "s", expect_exit_code: 2 };
  const { executor: two, seen: seen2 } = recordingExecutor({ exit_code: 2, stdout: "done" });
  assert.equal((await grade(declared, { executor: two })).verdict, "PASS", "2 is this suite's success code");
  assert.equal(seen2[0].expect_exit_code, 2);
});

/* ==== 5. llm_judge ==== */

test("llm_judge with NO adapter is UNSCORABLE, reported as such, never 0", async () => {
  const spec: GraderSpec = { kind: "llm_judge", criterion: "is the answer polite?" };
  const result = await grade(spec, { output: "hello" });
  assert.equal(result.grader, "llm_judge");
  assert.equal(result.verdict, "UNSCORABLE");
  assert.equal(result.score, null);
  const detail = gradeDetail(result).toLowerCase();
  assert.ok(
    detail.includes("judge") || detail.includes("adapter"),
    `the UNSCORABLE must be REPORTED; detail was: ${gradeDetail(result)}`,
  );
});

test("llm_judge: an injected adapter's in-range score becomes PASS or FAIL", async () => {
  const spec: GraderSpec = { kind: "llm_judge", criterion: "is it polite?" };
  const seen: JudgeRequest[] = [];
  const polite = async (request: JudgeRequest) => {
    seen.push(request);
    return { score: 0.9, reason: "it greeted the user" };
  };
  const pass = await grade(spec, { output: "hello", judge: polite });
  assert.equal(pass.verdict, "PASS");
  assert.equal(pass.score, 0.9);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].grader, "llm_judge");
  assert.equal(seen[0].output, "hello");
  assert.equal(seen[0].criterion, "is it polite?");
  assert.equal(seen[0].score_min, 0);
  assert.equal(seen[0].score_max, 1);

  const rude = await grade(spec, { output: "go away", judge: async () => ({ score: 0.1 }) });
  assert.equal(rude.verdict, "FAIL");
});

test("llm_judge: a score outside the declared range is REFUSED, never coerced", async () => {
  const spec: GraderSpec = { kind: "llm_judge", criterion: "c", score_min: 0, score_max: 1 };
  for (const bad of [1.5, -0.2, "0.9", null, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = await grade(spec, { output: "x", judge: async () => ({ score: bad }) });
    assert.equal(result.verdict, "UNSCORABLE", `judge answered score=${String(bad)}`);
    assert.equal(result.score, null, "a refused score is never coerced into a number");
  }
});

test("llm_judge: a BOOLEAN verdict is recorded as a coarser claim than a score", async () => {
  const result = await grade(
    { kind: "llm_judge", criterion: "is it polite?" },
    { output: "hello", judge: async () => ({ passed: true, reason: "greeted" }) },
  );
  assert.equal(result.verdict, "PASS");
  assert.equal(
    result.score_source,
    "judge_passed_boolean",
    "a restated boolean must not read as a graded score",
  );
});

test("llm_judge: no output, and a throwing judge, are UNSCORABLE", async () => {
  const spec: GraderSpec = { kind: "llm_judge", criterion: "c" };
  const noOutput = await grade(spec, { judge: async () => ({ score: 1 }) });
  assert.equal(noOutput.verdict, "UNSCORABLE", "nothing to judge is not a perfect score");

  const threw = await grade(spec, {
    output: "x",
    judge: () => {
      throw new Error("no llm adapter configured on this host");
    },
  });
  assert.equal(threw.verdict, "UNSCORABLE");
  assert.equal(threw.score, null);
});

/* ==== 6. `grade` IS TOTAL ==== */

test("grade NEVER throws: a hostile-spec sweep all returns a well-formed result", async () => {
  const hostile: Array<[string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "exact_match"],
    ["a number", 7],
    ["an array", []],
    ["an empty object", {}],
    ["an unknown kind", { kind: "vibes" }],
    ["a null kind", { kind: null }],
    ["a non-string kind", { kind: 42 }],
    ["exact_match with no expected", { kind: "exact_match" }],
    ["exact_match with a non-string expected", { kind: "exact_match", expected: 42 }],
    ["regex with no pattern", { kind: "regex" }],
    ["regex with a number pattern", { kind: "regex", pattern: 42 }],
    ["json_schema with no schema", { kind: "json_schema" }],
    ["json_schema with a junk schema", { kind: "json_schema", schema: "type" }],
    ["test_result with no command", { kind: "test_result" }],
    ["compiler_result with a number command", { kind: "compiler_result", command: 42 }],
    ["custom_script with a bad expect", { kind: "custom_script", command: "s", expect_exit_code: "0" }],
    ["llm_judge with no criterion", { kind: "llm_judge" }],
    ["llm_judge with an inverted range", { kind: "llm_judge", criterion: "c", score_min: 0.9, score_max: 0.1 }],
  ];
  for (const [label, spec] of hostile) {
    const result = await grade(spec as GraderSpec, {});
    assert.ok(GRADE_VERDICTS.includes(result.verdict as never), `${label}: verdict ${result.verdict}`);
    assert.ok(Array.isArray(result.evidence), `${label}: evidence must be an array`);
    if (result.verdict === "UNSCORABLE") {
      assert.equal(result.score, null, `${label}: UNSCORABLE must carry a null score`);
    } else {
      assert.equal(typeof result.score, "number", `${label}: PASS/FAIL must carry a number`);
      assert.ok(Number.isFinite(result.score as number), `${label}: score must be finite`);
      assert.ok((result.score as number) >= 0 && (result.score as number) <= 1, `${label}: score in [0,1]`);
    }
    assert.ok(gradeDetail(result).length > 0, `${label}: every result must say something`);
  }
});

test("grade distinguishes FAILED from UNSCORABLE: same grader, two different claims", async () => {
  // This is the whole §20 distinction. If these two collapsed into one value the
  // suite could not tell "the cluster is wrong" from "we could not look".
  const wrong = await grade({ kind: "exact_match", expected: "a" }, { output: "b" });
  const unmeasurable = await grade({ kind: "exact_match", expected: "a" }, {});
  assert.equal(wrong.verdict, "FAIL");
  assert.equal(wrong.score, 0);
  assert.equal(unmeasurable.verdict, "UNSCORABLE");
  assert.equal(unmeasurable.score, null);
  assert.notEqual(wrong.score, unmeasurable.score);
});

/* ==== 7. cluster_version is REAL, read from the repository's own package.json ==== */

test("parseClusterVersion: reads `version`, returns null rather than inventing one", () => {
  assert.equal(parseClusterVersion({ version: "0.2.0" }), "0.2.0");
  assert.equal(parseClusterVersion({ version: "  1.2.3  " }), "1.2.3");
  for (const junk of [null, undefined, "0.2.0", 7, [], {}, { version: 7 }, { version: "  " }]) {
    assert.equal(parseClusterVersion(junk), null, `junk: ${JSON.stringify(junk)}`);
  }
});

test("readPackageClusterVersion: returns the version THIS repository declares", () => {
  const real = readPackageClusterVersion();
  const declared = JSON.parse(readSource(join(ROOT, "package.json"))) as { version?: unknown };
  assert.equal(typeof declared.version, "string", "package.json must declare a version");
  assert.equal(real, declared.version, "the harness must read the repo package.json, not hard-code one");
  assert.notEqual(real, "0.0.0", "a default would be indistinguishable from a real read");
  assert.equal(readPackageClusterVersion(join(ROOT, "package.json.does-not-exist")), null);
});

test("runSuite stamps the real cluster_version by default, and honours an override", async () => {
  const suite: EvalSuite = {
    suite_id: "version-probe",
    tasks: [{ task_id: "t1", grader: { kind: "exact_match", expected: "a" } }],
  };
  const runner = (): TaskOutcome => ({ output: "a", metrics: { success: true } });
  const opts = { started_at: "2026-01-01T00:00:00.000Z", runner };

  const byDefault = await runSuite(null, suite, opts);
  assert.equal(byDefault.cluster_version, readPackageClusterVersion());

  const overridden = await runSuite(null, suite, { ...opts, cluster_version: "9.9.9-test" });
  assert.equal(overridden.cluster_version, "9.9.9-test");
});

/* ==== 8. runSuite: UNAVAILABLE is never 0 ==== */

/** Two tasks; the second declares NO metrics at all, so half the suite is unmeasured. */
function mixedSuite(): EvalSuite {
  return {
    suite_id: "mixed",
    tasks: [
      {
        task_id: "measured",
        grader: { kind: "exact_match", expected: "yes" },
        prompt: "answer yes",
      },
      {
        task_id: "silent",
        grader: { kind: "regex", pattern: "^yes$" },
        prompt: "answer yes too",
      },
    ],
  };
}

test("every one of the nine metrics is always present, measured or UNAVAILABLE", async () => {
  const run = await runSuite(null, mixedSuite(), {
    started_at: "2026-01-01T00:00:00.000Z",
    runner: (task): TaskOutcome =>
      task.task_id === "measured"
        ? {
            output: "yes",
            duration_ms: 12,
            metrics: {
              success: true,
              tool_calls: 2,
              tool_calls_correct: 1,
              memories_selected: 4,
              memories_relevant: 3,
              memory_tokens: 100,
              history_tokens: 20,
              tool_tokens: 10,
              context_tokens: 130,
              output_tokens: 5,
              latency_ms: 12,
              verification_run: true,
              verification_pass: true,
              retry_count: 0,
              cache_evaluated: true,
              cache_hit_observed: false,
            },
          }
        : { output: "yes", duration_ms: 7 },
  });

  assert.equal(run.scores.length, 9, "§20 names nine metrics; a run must answer all nine");
  assert.deepEqual(run.scores.map((s) => s.metric), [...METRIC_NAMES], "and in §20's order");

  for (const score of run.scores) {
    assert.ok(score.reason.length > 0, `${score.metric} must say why it is what it is`);
    assert.equal(score.direction, METRIC_DIRECTIONS[score.metric]);
    assert.equal(score.unit, METRIC_UNITS[score.metric]);
    if (score.available) {
      assert.equal(typeof score.value, "number", `${score.metric} available means a number`);
      assert.ok(score.samples > 0, "available with zero samples is impossible");
    } else {
      assert.equal(score.value, null, `${score.metric} unmeasured must be null, never 0`);
    }
  }
});

test("a suite with no runner measures NOTHING: every metric UNAVAILABLE, never 0", async () => {
  const run = await runSuite(null, mixedSuite(), { started_at: "2026-01-01T00:00:00.000Z" });
  assert.equal(run.persisted, false, "no db was supplied, so nothing was written");
  assert.equal(run.unscorable_tasks, 2, "with no task runner every task is UNSCORABLE");
  assert.equal(run.degraded, true);
  assert.equal(run.status, "degraded");
  for (const score of run.scores) {
    assert.equal(score.available, false, `${score.metric} cannot be measured without a runner`);
    assert.equal(score.value, null, `${score.metric} must be null and not 0`);
    assert.ok(score.reason.length > 0, `${score.metric} must name why it is unavailable`);
  }
  for (const result of run.results) {
    assert.equal(result.verdict, "UNSCORABLE");
    assert.equal(result.score, null);
    assert.equal(result.passed, null, "0 and NULL are different claims; UNSCORABLE is NULL");
    assert.equal(result.not_run, true);
  }
});

test("an EMPTY suite is `empty` — a third state beside completed and degraded", async () => {
  const run = await runSuite(
    null,
    { suite_id: "nothing", tasks: [] },
    { started_at: "2026-01-01T00:00:00.000Z", runner: () => ({ output: "x" }) },
  );
  assert.equal(run.status, "empty");
  assert.equal(run.results.length, 0);
  assert.equal(run.scores.length, 9, "the nine metrics are enumerated even with no tasks");
  assert.ok(run.scores.every((s) => s.available === false && s.value === null));
});

test("a fully measured suite is `completed`, and only then", async () => {
  const run = await runSuite(null, mixedSuite(), {
    started_at: "2026-01-01T00:00:00.000Z",
    runner: (task): TaskOutcome => ({
      output: task.task_id === "measured" ? "yes" : "no",
      duration_ms: 3,
      metrics: { success: task.task_id === "measured" },
    }),
  });
  assert.equal(run.status, "completed", "every task reached PASS or FAIL");
  assert.equal(run.degraded, false);
  assert.equal(run.unscorable_tasks, 0);
  assert.deepEqual(run.results.map((r) => r.verdict).sort(), ["FAIL", "PASS"]);
  assert.equal(run.results.find((r) => r.task_id === "silent")?.passed, 0, "a FAIL is passed = 0");
});

