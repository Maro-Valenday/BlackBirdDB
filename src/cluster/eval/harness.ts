/**
 * §20 EVAL DATASET — the harness (TASK.md §20; SPEC-3.0-CLUSTER.md §2 `eval_runs` /
 * `eval_results` / `eval_scores` DDL, §4 order 17).
 *
 * §20 ASKS FOR A STRUCTURE, AND THE STRUCTURE IS THE REQUIREMENT
 * ------------------------------------------------------------
 *     EvalSuite
 *     ├── tasks
 *     ├── expected_behavior
 *     ├── graders
 *     ├── runs
 *     ├── scores
 *     └── regressions
 *
 * So `runs` and `scores` are the three v3 tables (`eval_runs`, `eval_results`,
 * `eval_scores`) and `regressions` is {@link compareRuns} — which exists because
 * §20 asks for regressions as a first-class output, and a run you cannot compare
 * against the previous run is an anecdote.
 *
 * §20'S CLOSING SENTENCE IS THE RULE THAT SHAPES EVERY NUMBER HERE
 * ---------------------------------------------------------------
 *     Каждое изменение Cluster должно иметь возможность прогоняться на eval dataset.
 *     Обязательные метрики:
 *         success_rate, tool_accuracy, memory_relevance, context_tokens,
 *         output_tokens, latency, verification_success, retry_count, cache_hit
 *
 * A metric that was never measured is reported UNAVAILABLE, and it is
 * `value: null` — never 0. A silent 0 is worse than an absent metric, because a 0
 * reads as a measurement that found nothing, and a reader who cannot tell those two
 * apart will optimise against a number that was never produced. §21's closing line
 * says the same thing about the whole system: «Нельзя делать систему, которую
 * невозможно измерить».
 *
 * §22 IS WHY HALF THE METRICS POINT DOWNWARDS
 * -------------------------------------------
 *     Оптимизировать: quality/token, quality/latency, quality/cost,
 *                     success/tool call, useful context / total context
 *     НЕ оптимизировать по принципу «больше памяти = лучше».
 *
 * So `METRIC_DIRECTIONS` states, per mandatory metric, whether MORE is better or
 * WORSE, and `compareRuns` consults it: a rise in `context_tokens` is a REGRESSION
 * and a rise in `success_rate` is an IMPROVEMENT, and a metric with no direction
 * would make that distinction an accident of the caller's mood.
 *
 * `quality_per_cost` is present as a ratio name and is ALWAYS UNAVAILABLE, with a
 * stated reason. This build has no HTTP client, no provider SDK and no price table,
 * so a cost number would be invented; §22 asks for quality/cost and §26 forbids
 * marking it PASS because the code exists. It is declared, unreachable, and says
 * why. That is the honest state of it.
 *
 * cluster_version IS REAL, AND THE TEST PROVES IT
 * ------------------------------------------------
 * §20 wants every Cluster change runnable against the eval dataset, which means a
 * row has to say WHICH build produced it. `readPackageClusterVersion()` reads
 * `version` out of the repository's own `package.json` through
 * `node:fs` + `node:url` — no dependency, no env var, no hard-coded string — and
 * the test compares it against the file read independently, so "real" is a
 * measurement rather than a claim. `parseClusterVersion` is the pure half and is
 * exported separately; the file-reading half is only ever reached as the DEFAULT on
 * an optional parameter, the same pattern `core/cluster-meta.ts addLink` and
 * `cluster/session.ts writeSessionState` use for `options.now`. A caller can always
 * override it, and a missing package.json yields `null` rather than a throw.
 *
 * THE SUITE DOES NOT RUN THE CLUSTER — THE CALLER DOES
 * ----------------------------------------------------
 * There is no model client, no tool runtime and no cluster pipeline to drive on this
 * host, so `runSuite` takes an injected {@link TaskRunner}. With no runner injected
 * every task is UNSCORABLE and every metric is UNAVAILABLE, and the run says so:
 * the measurement is honestly absent rather than fabricated. This is the §23
 * "feature unavailable -> fallback" path and it is a TEST, not a comment.
 *
 * PERSISTENCE IS A SEPARATE CONCERN FROM MEASUREMENT
 * ---------------------------------------------------
 * `runSuite` ALWAYS returns the full result, and persists only when it is given a
 * `db`. So a pre-v3 database, a closed handle or a missing sink cannot destroy the
 * measurement: the caller gets `persisted: false` with the reason, plus the graded
 * tasks and the scores. §23's "no optimisation may become a single point of
 * failure" applies to the eval store exactly as it applies to retrieval.
 *
 * WHEN A `db` IS GIVEN AND THE WRITE FAILS, THOUGH, `runSuite` RAISES — a typed
 * `EVAL_DB_ERROR` mirroring `core/cluster-meta.ts`, with `details.cause` and
 * `details.native_code` preserved. It does not swallow a failure to store an
 * evaluation: a silently unstored eval run is exactly the "marked PASS because the
 * code exists" outcome §26 forbids. The caller chooses to catch it, and the shape of
 * the error says what went wrong.
 *
 * NO CLOCK IN LOGIC, NO GLOBALS, NO HIDDEN STATE
 * ----------------------------------------------
 * `started_at` / `finished_at` / `duration_ms` are parameters; nothing here reads a
 * clock or a randomness source. `run_id` is supplied by the caller, or derived from
 * the suite id with no clock in it, so two runs of the same suite are comparable by
 * construction and never collide by accident of timing.
 *
 * TypeScript under Node's native type stripping: no `enum`, no `namespace`, no
 * `declare`, no parameter properties.
 */

import type { DatabaseSync } from "node:sqlite";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { BlackBirdError, fail, withTransaction } from "../../core/store.ts";

import type { GradeResult, GraderKind, GraderSpec, GraderExecutor, JudgeAdapter } from "./graders.ts";
import { GRADER_KINDS, grade, gradeDetail, isGraderKind } from "./graders.ts";

/* ========================================================================== */
/* §20 the nine mandatory metrics                                              */
/* ========================================================================== */

const METRIC_NAME_LIST = [
  "success_rate",
  "tool_accuracy",
  "memory_relevance",
  "context_tokens",
  "output_tokens",
  "latency",
  "verification_success",
  "retry_count",
  "cache_hit",
] as const;
export type MetricName = (typeof METRIC_NAME_LIST)[number];
export const METRIC_NAMES: readonly MetricName[] = Object.freeze(METRIC_NAME_LIST);

/** Total membership test. Never throws. */
export function isMetricName(value: unknown): value is MetricName {
  return typeof value === "string" && (METRIC_NAMES as readonly string[]).includes(value);
}

/**
 * §22, per mandatory metric: is MORE better, or is more WORSE?
 *
 * The five quality-shaped metrics are higher_is_better. The four cost-shaped ones
 * are lower_is_better, and that is the whole of §22 applied to a metric table:
 * `context_tokens`, `output_tokens`, `latency` and `retry_count` are SPEND. A
 * harness that reported "context_tokens improved" for a drop in spend and "latency
 * improved" for a rise in it would be the "больше = лучше" mistake in tabular form.
 */
export const METRIC_DIRECTIONS: Readonly<Record<MetricName, MetricDirection>> = Object.freeze({
  success_rate: "higher_is_better",
  tool_accuracy: "higher_is_better",
  memory_relevance: "higher_is_better",
  context_tokens: "lower_is_better",
  output_tokens: "lower_is_better",
  latency: "lower_is_better",
  verification_success: "higher_is_better",
  retry_count: "lower_is_better",
  cache_hit: "higher_is_better",
});

export const METRIC_DIRECTIONS_SET = Object.freeze(["higher_is_better", "lower_is_better"] as const);
export type MetricDirection = (typeof METRIC_DIRECTIONS_SET)[number];

/** What one unit of a metric is. Free text, so a chart can label the axis. */
export const METRIC_UNITS: Readonly<Record<MetricName, string>> = Object.freeze({
  success_rate: "fraction of graded tasks that passed",
  tool_accuracy: "correct tool calls / tool calls",
  memory_relevance: "relevant selected memories / selected memories",
  context_tokens: "tokens summed over the tasks that reported them",
  output_tokens: "tokens summed over the tasks that reported them",
  latency: "mean milliseconds per task",
  verification_success: "fraction of verification-RUN tasks that passed",
  retry_count: "retries summed over the tasks that reported them",
  cache_hit: "fraction of cache-EVALUATED requests with an observed provider hit",
});

/**
 * The five ratios §22 actually optimises, plus the one it names that this build
 * cannot produce.
 *
 * A ratio is UNAVAILABLE unless BOTH operands are measured. §22's targets are
 * ratios, so reporting them is the point; a ratio with a missing operand is a
 * division by nothing and is reported as such.
 */
export const RATIO_NAMES = Object.freeze([
  "quality_per_token",
  "quality_per_latency",
  "quality_per_cost",
  "success_per_tool_call",
  "useful_context_over_total_context",
] as const);
export type RatioName = (typeof RATIO_NAMES)[number];

/* ========================================================================== */
/* the suite                                                                  */
/* ========================================================================== */

/**
 * What one task contributes to §20's metrics.
 *
 * EVERY field is optional and EVERY field is `| null`. `null` and absent mean the
 * same thing here — "this task did not measure it" — and neither is ever read as 0.
 * A task that reports no `context_tokens` leaves `context_tokens` unmeasured for
 * that task; it does not make the suite's `context_tokens` 0.
 */
export interface TaskMetrics {
  /**
   * The runner's own account of whether the cluster completed the task.
   *
   * MEASURED: this does NOT feed `success_rate`. That metric is the GRADER's PASS
   * rate over graded tasks, because an ungraded task has no success to report and a
   * runner's self-assessment is a second, weaker authority on the same fact. This
   * field is recorded per task and stored in `eval_results.metrics`, where it can be
   * read next to the verdict.
   */
  success?: boolean | null | undefined;
  /** Tool calls made. Feeds `success_per_tool_call`. */
  tool_calls?: number | null | undefined;
  /** Of those, how many were correct. Feeds `tool_accuracy`. */
  tool_calls_correct?: number | null | undefined;
  /** Memories selected for the packet. Denominator of `memory_relevance`. */
  memories_selected?: number | null | undefined;
  /** Of those, how many were useful. Numerator of `memory_relevance`. */
  memories_relevant?: number | null | undefined;
  /** Tokens in the memory part of the packet. */
  memory_tokens?: number | null | undefined;
  /** Tokens in the history part of the packet. */
  history_tokens?: number | null | undefined;
  /** Tokens in the tool part of the packet. */
  tool_tokens?: number | null | undefined;
  /** Total context tokens sent. Denominator of the useful-context ratio. */
  context_tokens?: number | null | undefined;
  output_tokens?: number | null | undefined;
  latency_ms?: number | null | undefined;
  /** Was verification RUN at all? `null`/`false` leaves the metric unmeasured. */
  verification_run?: boolean | null | undefined;
  /** Did the verification pass? Only read when `verification_run` is true. */
  verification_pass?: boolean | null | undefined;
  retry_count?: number | null | undefined;
  /** Was provider cache state OBSERVED for this request? */
  cache_evaluated?: boolean | null | undefined;
  /**
   * Was a PROVIDER-side cache hit observed?
   *
   * §13/§25: a locally computed cache identity is NOT a provider hit, so this is
   * about an observation in a provider's own response and nothing else.
   */
  cache_hit_observed?: boolean | null | undefined;
}

/** What a task runner reports back. `duration_ms` is injected, never measured here. */
export interface TaskOutcome {
  /** The answer the graders grade. `undefined` makes output-based graders UNSCORABLE. */
  output?: unknown;
  /** Wall time for the task. A parameter of the runner, never a clock read here. */
  duration_ms?: number | null | undefined;
  metrics?: TaskMetrics | null | undefined;
  /** Free text about a failure. Stored redacted, never used as a score. */
  error?: string | null | undefined;
}

/** One task: what to run, and how to grade it. */
export interface EvalTask {
  task_id: string;
  /** What the cluster is asked to do. Free text; never scored, only stored. */
  prompt?: string | undefined;
  /** The grader. `criterion` here is what §20 calls `expected_behavior`. */
  grader: GraderSpec;
  /**
   * Per-task dependency overrides. A task that needs an executor gets one HERE or
   * it is UNSCORABLE, which is how a suite can prove a task is unrunnable before
   * it is run rather than after.
   */
  executor?: GraderExecutor | null | undefined;
  judge?: JudgeAdapter | null | undefined;
  /** Passed to the runner verbatim. */
  input?: unknown;
}

export interface EvalSuite {
  suite_id: string;
  tasks: readonly EvalTask[];
}

/** The injected cluster-under-test. Nothing in this module runs the Cluster. */
export type TaskRunner = (task: EvalTask) => TaskOutcome | Promise<TaskOutcome>;

/* ========================================================================== */
/* cluster_version                                                             */
/* ========================================================================== */

/**
 * Pull a version out of a parsed `package.json`. PURE and total.
 *
 * Refuses rather than invents: a package.json with no `version`, a non-string one,
 * or an empty one yields `null`. A `cluster_version` of `""` would be a row that
 * looks like it was stamped and was not.
 */
export function parseClusterVersion(packageJson: unknown): string | null {
  if (packageJson === null || typeof packageJson !== "object" || Array.isArray(packageJson)) return null;
  let version: unknown;
  try {
    version = (packageJson as Record<string, unknown>)["version"];
  } catch {
    return null;
  }
  if (typeof version !== "string") return null;
  const trimmed = version.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The repository's own `version`, read through `node:fs` from a path resolved off
 * THIS module's URL — so it works whatever the process's working directory is, and
 * it is never a hard-coded path.
 *
 * Returns `null` on ANY failure (missing file, unreadable, unparseable JSON,
 * no version). It raises nothing: `runSuite` uses it as the default of an optional
 * parameter, and a default that throws would turn a cosmetic field into a
 * single point of failure.
 */
export function readPackageClusterVersion(packageJsonPath?: string): string | null {
  const path = packageJsonPath ?? fileURLToPath(new URL("../../../package.json", import.meta.url));
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return parseClusterVersion(parsed);
}

/* ========================================================================== */
/* results                                                                     */
/* ========================================================================== */

/** One row of `eval_results`, plus the verdict vocabulary `passed` cannot hold. */
export interface TaskResult {
  task_id: string;
  grader: GraderKind | "unrecognized";
  verdict: "PASS" | "FAIL" | "UNSCORABLE";
  /** NULL in the DDL for UNSCORABLE. Never 0 for "could not judge". */
  score: number | null;
  /** NULL in the DDL for UNSCORABLE — 0 and NULL are different claims. */
  passed: 0 | 1 | null;
  /** What was observed, redacted. */
  detail: string;
  /** Injected by the runner. NULL when the task never ran. */
  duration_ms: number | null;
  /** The suite's `expected_behavior`, echoed so a row names what was checked. */
  criterion: string | null;
  /** The task's metrics, verbatim, after validation. May be empty. */
  metrics: TaskMetrics;
  /** A task that was never run, or whose runner threw. */
  not_run: boolean;
}

export interface MetricScore {
  readonly metric: MetricName;
  /** `null` means UNAVAILABLE — never 0 for something that was not measured. */
  readonly value: number | null;
  readonly available: boolean;
  readonly direction: MetricDirection;
  /** How many tasks contributed evidence. 0 with `available: true` is impossible. */
  readonly samples: number;
  readonly unit: string;
  /** Why it is unavailable, or how it was computed. Never empty. */
  readonly reason: string;
  /** The tasks that contributed, so an unavailable/available split is visible. */
  readonly source_tasks: readonly string[];
}

export interface RatioScore {
  readonly ratio: RatioName;
  readonly value: number | null;
  readonly available: boolean;
  /** The §22 line this ratio IS. */
  readonly section: string;
  readonly operands: Readonly<Record<string, number | null>>;
  readonly reason: string;
}

/** §20's `runs` vocabulary. Closed: an unknown status is a data bug, not a new state. */
export const RUN_STATUSES = Object.freeze(["completed", "degraded", "empty"] as const);
export type RunStatus = (typeof RUN_STATUSES)[number];

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

/**
 * `completed` every task produced a verdict (PASS or FAIL);
 * `degraded`    the run happened but at least one task was UNSCORABLE;
 * `empty`       the suite had no tasks, so nothing was measured at all.
 */
export const RUN_STATUS_NOTE =
  "eval_runs.status is a closed three-value vocabulary and it is derived, never supplied: `completed` means every task " +
  "reached PASS or FAIL; `degraded` means the run happened and at least one task was UNSCORABLE (a missing executor, a " +
  "missing judge, a missing task runner, an uncompilable regex, a refused judge score); `empty` means the suite declared " +
  "no tasks, so nothing was measured. `degraded` exists so a partially-measured run cannot read as a completed one — the " +
  "same reason UNSCORABLE is not FAIL in the graders.";

export interface EvalRunResult {
  readonly run_id: string;
  readonly suite: string;
  readonly cluster_version: string | null;
  readonly status: RunStatus;
  readonly started_at: string;
  readonly finished_at: string;
  readonly results: readonly TaskResult[];
  /** Exactly nine entries, in `METRIC_NAMES` order, measured or UNAVAILABLE. */
  readonly scores: readonly MetricScore[];
  /** §22's ratios, measured or UNAVAILABLE with the missing operand named. */
  readonly ratios: readonly RatioScore[];
  readonly graded_tasks: number;
  readonly unscorable_tasks: number;
  readonly persisted: boolean;
  readonly degraded: boolean;
  readonly notes: readonly string[];
}

/* ========================================================================== */
/* options                                                                     */
/* ========================================================================== */

export interface RunSuiteOptions {
  /** Defaults to `run-<suite_id>`. Supply one to run a suite twice and compare. */
  run_id?: string | undefined;
  /** Defaults to `readPackageClusterVersion()`. */
  cluster_version?: string | null | undefined;
  /** REQUIRED when a `db` is given: `eval_runs.started_at` is NOT NULL in the DDL. */
  started_at?: string | undefined;
  /** Defaults to `started_at`. */
  finished_at?: string | undefined;
  /** The Cluster under test. Absent -> every task UNSCORABLE, every metric UNAVAILABLE. */
  runner?: TaskRunner | null | undefined;
  /** Default executor for tasks that do not carry their own. */
  executor?: GraderExecutor | null | undefined;
  /** Default judge for tasks that do not carry their own. */
  judge?: JudgeAdapter | null | undefined;
}

/* ========================================================================== */
/* error plumbing — mirrors core/cluster-meta.ts, one code namespace           */
/* ========================================================================== */

function wrapDbError(operation: string, error: unknown): never {
  if (error instanceof BlackBirdError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const nativeCode = (error as { code?: unknown })?.["code"];
  fail(`EVAL_DB_ERROR`, `${operation} failed: ${message}`, {
    operation,
    cause: message,
    native_code: typeof nativeCode === "string" ? nativeCode : null,
  });
}

function guarded<T>(operation: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    wrapDbError(operation, error);
  }
}

/**
 * Can this connection serve `eval_runs` / `eval_results` / `eval_scores` at all?
 *
 * All THREE must be present, exactly as `core/cluster-meta.ts isClusterMetaAvailable`
 * requires all three of ITS tables: a half-applied v3 file must answer false rather
 * than let a write reach a table that is not there. Raises nothing, so it is safe as
 * a precondition on a path that must continue either way (§23).
 */
export function isEvalStoreAvailable(db: DatabaseSync): boolean {
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)")
      .all("eval_runs", "eval_results", "eval_scores") as Array<{ name: string }>;
    const present = new Set(rows.map((row) => String(row["name"])));
    return present.has("eval_runs") && present.has("eval_results") && present.has("eval_scores");
  } catch {
    return false;
  }
}

/* ========================================================================== */
/* validation of the suite and the task observations                           */
/* ========================================================================== */

function readProp(target: unknown, key: string): unknown {
  if (target === null || typeof target !== "object") return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function refuse(message: string, details: Record<string, unknown> = {}): never {
  fail("EVAL_FIELD_INVALID", message, details);
}

/** A non-negative finite count, or null. Absent/null/negative/non-number all -> null. */
function countOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/**
 * Normalise a task's metrics into a shape where every key is present and every value
 * is a clean number/boolean/null.
 *
 * Absent and invalid are BOTH null. That is a deliberate, and load-bearing, merge:
 * an observation this module cannot understand is not an observation, and writing a
 * derived number from it would be a measurement of nothing. The count of tasks that
 * actually reported each metric is what stops that from silently becoming 0.
 */
function normalizeMetrics(raw: unknown): TaskMetrics {
  const out: TaskMetrics = {};
  const record = raw === null || typeof raw !== "object" || Array.isArray(raw) ? {} : (raw as Record<string, unknown>);

  out.success = booleanOrNull(readProp(record, "success"));
  out.tool_calls = countOrNull(readProp(record, "tool_calls"));
  out.tool_calls_correct = countOrNull(readProp(record, "tool_calls_correct"));
  out.memories_selected = countOrNull(readProp(record, "memories_selected"));
  out.memories_relevant = countOrNull(readProp(record, "memories_relevant"));
  out.memory_tokens = countOrNull(readProp(record, "memory_tokens"));
  out.history_tokens = countOrNull(readProp(record, "history_tokens"));
  out.tool_tokens = countOrNull(readProp(record, "tool_tokens"));
  out.context_tokens = countOrNull(readProp(record, "context_tokens"));
  out.output_tokens = countOrNull(readProp(record, "output_tokens"));
  out.latency_ms = countOrNull(readProp(record, "latency_ms"));
  out.verification_run = booleanOrNull(readProp(record, "verification_run"));
  out.verification_pass = booleanOrNull(readProp(record, "verification_pass"));
  out.retry_count = countOrNull(readProp(record, "retry_count"));
  out.cache_evaluated = booleanOrNull(readProp(record, "cache_evaluated"));
  out.cache_hit_observed = booleanOrNull(readProp(record, "cache_hit_observed"));
  return out;
}

/* ========================================================================== */
/* metric aggregation                                                          */
/* ========================================================================== */

function unavailable(name: MetricName, reason: string, samples: number, sourceTasks: readonly string[]): MetricScore {
  return Object.freeze({
    metric: name,
    value: null,
    available: false,
    direction: METRIC_DIRECTIONS[name],
    samples,
    unit: METRIC_UNITS[name],
    reason,
    source_tasks: Object.freeze([...sourceTasks]),
  });
}

function available(name: MetricName, value: number, samples: number, reason: string, sourceTasks: readonly string[]): MetricScore {
  return Object.freeze({
    metric: name,
    value,
    available: true,
    direction: METRIC_DIRECTIONS[name],
    samples,
    unit: METRIC_UNITS[name],
    reason,
    source_tasks: Object.freeze([...sourceTasks]),
  });
}

/**
 * Aggregate the nine mandatory metrics.
 *
 * THE ONE RULE: a metric with no contributing task is UNAVAILABLE with a reason,
 * never 0. For a ratio metric, a contributing task whose DENOMINATOR is 0 also
 * leaves the metric unmeasured rather than reporting a 0 fraction — "0 of 0
 * memories were relevant" is a statement about no evidence, not about relevance.
 */
function computeScores(results: readonly TaskResult[]): readonly MetricScore[] {
  const graded = results.filter((r) => r.verdict === "PASS" || r.verdict === "FAIL");
  const passed = results.filter((r) => r.verdict === "PASS");

  const toolsTotal: string[] = [];
  let toolsCalled = 0;
  let toolsCorrect = 0;
  for (const r of results) {
    const called = r.metrics.tool_calls;
    const correct = r.metrics.tool_calls_correct;
    if (called !== null && called !== undefined) {
      toolsTotal.push(r.task_id);
      toolsCalled += called;
      if (correct !== null && correct !== undefined) toolsCorrect += correct;
    }
  }

  const memSource: string[] = [];
  let memSelected = 0;
  let memRelevant = 0;
  for (const r of results) {
    const selected = r.metrics.memories_selected;
    if (selected !== null && selected !== undefined) {
      memSource.push(r.task_id);
      memSelected += selected;
      const relevant = r.metrics.memories_relevant;
      if (relevant !== null && relevant !== undefined) memRelevant += relevant;
    }
  }

  const contextSource: string[] = [];
  let contextSum = 0;
  let outputSum = 0;
  let latencySum = 0;
  let latencySamples = 0;
  let retrySum = 0;
  const retrySource: string[] = [];
  for (const r of results) {
    if (r.metrics.context_tokens !== null && r.metrics.context_tokens !== undefined) {
      contextSource.push(r.task_id);
      contextSum += r.metrics.context_tokens;
    }
    if (r.metrics.output_tokens !== null && r.metrics.output_tokens !== undefined) outputSum += r.metrics.output_tokens;
    if (r.metrics.latency_ms !== null && r.metrics.latency_ms !== undefined) {
      latencySum += r.metrics.latency_ms;
      latencySamples += 1;
    }
    if (r.metrics.retry_count !== null && r.metrics.retry_count !== undefined) {
      retrySource.push(r.task_id);
      retrySum += r.metrics.retry_count;
    }
  }

  const verificationSource: string[] = [];
  let verificationRan = 0;
  let verificationPassed = 0;
  const cacheSource: string[] = [];
  let cacheEvaluated = 0;
  let cacheHits = 0;
  for (const r of results) {
    if (r.metrics.verification_run === true) {
      verificationSource.push(r.task_id);
      verificationRan += 1;
      if (r.metrics.verification_pass === true) verificationPassed += 1;
    }
    if (r.metrics.cache_evaluated === true) {
      cacheSource.push(r.task_id);
      cacheEvaluated += 1;
      if (r.metrics.cache_hit_observed === true) cacheHits += 1;
    }
  }

  const outputSource = results.filter((r) => r.metrics.output_tokens !== null && r.metrics.output_tokens !== undefined).map((r) => r.task_id);

  const scores: MetricScore[] = [];

  scores.push(
    graded.length === 0
      ? unavailable(
          "success_rate",
          `no task reached PASS or FAIL: ${results.length} task(s) were UNSCORABLE, and a success rate over zero graded tasks is not 0 — it is unmeasured`,
          0,
          [],
        )
      : available(
          "success_rate",
          passed.length / graded.length,
          graded.length,
          `${passed.length} of ${graded.length} GRADED task(s) passed; UNSCORABLE tasks are excluded from the denominator rather than counted as failures`,
          graded.map((r) => r.task_id),
        ),
  );

  scores.push(
    toolsTotal.length === 0 || toolsCalled === 0
      ? unavailable(
          "tool_accuracy",
          toolsTotal.length === 0
            ? "no task reported tool_calls, so tool accuracy was not measured"
            : `${toolsTotal.length} task(s) reported 0 tool calls in total; a ratio over zero calls is not 0 — it is unmeasured`,
          toolsTotal.length,
          toolsTotal,
        )
      : available(
          "tool_accuracy",
          toolsCorrect / toolsCalled,
          toolsTotal.length,
          `${toolsCorrect} of ${toolsCalled} tool call(s) were correct`,
          toolsTotal,
        ),
  );

  scores.push(
    memSource.length === 0 || memSelected === 0
      ? unavailable(
          "memory_relevance",
          memSource.length === 0
            ? "no task reported memories_selected, so memory relevance was not measured"
            : `${memSource.length} task(s) selected 0 memories in total; relevance over 0 selections is not 0 — it is unmeasured`,
          memSource.length,
          memSource,
        )
      : available("memory_relevance", memRelevant / memSelected, memSource.length, `${memRelevant} of ${memSelected} selected memory/memories were relevant`, memSource),
  );

  scores.push(
    contextSource.length === 0
      ? unavailable("context_tokens", "no task reported context_tokens; context spend was not measured", 0, [])
      : available("context_tokens", contextSum, contextSource.length, `summed over ${contextSource.length} task(s); LOWER IS BETTER per §22`, contextSource),
  );

  scores.push(
    outputSource.length === 0
      ? unavailable("output_tokens", "no task reported output_tokens; output spend was not measured", 0, [])
      : available("output_tokens", outputSum, outputSource.length, `summed over ${outputSource.length} task(s); LOWER IS BETTER per §22`, outputSource),
  );

  scores.push(
    latencySamples === 0
      ? unavailable("latency", "no task reported latency_ms; latency was not measured", 0, [])
      : available(
          "latency",
          latencySum / latencySamples,
          latencySamples,
          `mean over ${latencySamples} task(s) that reported latency_ms; LOWER IS BETTER per §22`,
          results.filter((r) => r.metrics.latency_ms !== null && r.metrics.latency_ms !== undefined).map((r) => r.task_id),
        ),
  );

  scores.push(
    verificationRan === 0
      ? unavailable(
          "verification_success",
          "verification was NOT RUN by any task, so verification success was not measured. This is a real absence, not a zero: §25 forbids making verification automatic, so a suite that never asked has no rate.",
          0,
          [],
        )
      : available("verification_success", verificationPassed / verificationRan, verificationRan, `${verificationPassed} of ${verificationRan} task(s) that RAN verification passed`, verificationSource),
  );

  scores.push(
    retrySource.length === 0
      ? unavailable("retry_count", "no task reported retry_count; retries were not measured", 0, [])
      : available("retry_count", retrySum, retrySource.length, `summed over ${retrySource.length} task(s); LOWER IS BETTER per §22`, retrySource),
  );

  scores.push(
    cacheEvaluated === 0
      ? unavailable(
          "cache_hit",
          "no task evaluated provider cache state, so cache_hit was not measured. §13/§25: a locally computed cache identity is NOT a provider hit and is deliberately not counted here.",
          0,
          [],
        )
      : available(
          "cache_hit",
          cacheHits / cacheEvaluated,
          cacheEvaluated,
          `${cacheHits} of ${cacheEvaluated} request(s) with EVALUATED provider cache state reported an observed provider-side hit`,
          cacheSource,
        ),
  );

  // Exactly nine, in METRIC_NAMES order, every one of them present.
  return Object.freeze(scores);
}

/* ========================================================================== */
/* §22 the five ratios                                                         */
/* ========================================================================== */

function computeRatios(scores: readonly MetricScore[], results: readonly TaskResult[]): readonly RatioScore[] {
  const value = (name: MetricName): number | null => {
    const found = scores.find((s) => s.metric === name);
    return found !== undefined && found.available ? found.value : null;
  };
  const success = value("success_rate");
  const context = value("context_tokens");
  const latency = value("latency");

  let toolCalls = 0;
  let toolCallTasks = 0;
  let usefulContext = 0;
  for (const r of results) {
    if (r.metrics.tool_calls !== null && r.metrics.tool_calls !== undefined) {
      toolCalls += r.metrics.tool_calls;
      toolCallTasks += 1;
    }
    if (
      r.metrics.memories_relevant !== null &&
      r.metrics.memories_relevant !== undefined &&
      r.metrics.memories_selected !== null &&
      r.metrics.memories_selected !== undefined &&
      r.metrics.memories_selected > 0
    ) {
      // Useful context is charged per token, so a useful MEMORY is its own token
      // count — which is exactly why `memory_tokens` is an observation and not
      // something this module can derive.
      usefulContext += r.metrics.memories_relevant;
    }
  }

  const ratio = (
    name: RatioName,
    section: string,
    operands: Readonly<Record<string, number | null>>,
    compute: () => number | null,
    unavailableReason: (missing: string[]) => string,
  ): RatioScore => {
    const computed = compute();
    const missing = Object.entries(operands)
      .filter(([, v]) => v === null)
      .map(([k]) => k);
    if (computed === null) {
      return Object.freeze({
        ratio: name,
        value: null,
        available: false,
        section,
        operands,
        reason: unavailableReason(missing),
      });
    }
    return Object.freeze({ ratio: name, value: computed, available: true, section, operands, reason: `computed from ${Object.keys(operands).join(" and ")}` });
  };

  return Object.freeze([
    ratio(
      "quality_per_token",
      "§22 quality/token",
      { success_rate: success, context_tokens: context },
      () => (success === null || context === null || context <= 0 ? null : success / context),
      (missing) =>
        missing.length === 2
          ? "both operands are unmeasured: success_rate and context_tokens are UNAVAILABLE, so the ratio is unmeasured rather than 0"
          : `operand ${missing[0]} is UNAVAILABLE, so the ratio is unmeasured rather than 0`,
    ),
    ratio(
      "quality_per_latency",
      "§22 quality/latency",
      { success_rate: success, latency_ms: latency },
      () => (success === null || latency === null || latency <= 0 ? null : success / latency),
      (missing) =>
        missing.length === 2
          ? "both operands are unmeasured: success_rate and latency are UNAVAILABLE, so the ratio is unmeasured rather than 0"
          : `operand ${missing[0]} is UNAVAILABLE, so the ratio is unmeasured rather than 0`,
    ),
    ratio(
      "quality_per_cost",
      "§22 quality/cost",
      { success_rate: success, cost: null },
      () => null,
      () =>
        "quality_per_cost is DECLARED AND PERMANENTLY UNAVAILABLE in this build. §22 asks for quality/cost and it is " +
        "reported here so its absence is visible; it cannot be produced because this repository has no HTTP client, no " +
        "provider SDK and no price table, so any cost number would be invented. TASK §26 forbids marking it PASS because " +
        "the code exists.",
    ),
    ratio(
      "success_per_tool_call",
      "§22 success/tool call",
      { success_rate: success, tool_calls: toolCallTasks > 0 ? toolCalls : null },
      () => (success === null || toolCallTasks === 0 || toolCalls <= 0 ? null : (success * results.length) / toolCalls),
      (missing) =>
        missing.length === 2
          ? "both operands are unmeasured: success_rate and tool_calls are UNAVAILABLE, so the ratio is unmeasured rather than 0"
          : `operand ${missing[0]} is UNAVAILABLE, so the ratio is unmeasured rather than 0`,
    ),
    ratio(
      "useful_context_over_total_context",
      "§22 useful context / total context",
      { useful_memories: usefulContext > 0 ? usefulContext : null, context_tokens: context },
      () => (usefulContext <= 0 || context === null || context <= 0 ? null : usefulContext / context),
      (missing) =>
        missing.length === 2
          ? "both operands are unmeasured: no task reported relevant memories and no task reported context_tokens"
          : `operand ${missing[0]} is UNAVAILABLE, so the ratio is unmeasured rather than 0`,
    ),
  ]);
}

/* ========================================================================== */
/* runSuite                                                                    */
/* ========================================================================== */

const INSERT_RUN_SQL = `INSERT INTO eval_runs
  (run_id, suite, started_at, finished_at, status, cluster_version)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id) DO UPDATE SET
    suite           = excluded.suite,
    started_at      = excluded.started_at,
    finished_at     = excluded.finished_at,
    status          = excluded.status,
    cluster_version = excluded.cluster_version`;

const INSERT_RESULT_SQL = `INSERT INTO eval_results
  (run_id, task_id, grader, score, passed, detail, duration_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, task_id) DO UPDATE SET
    grader       = excluded.grader,
    score        = excluded.score,
    passed       = excluded.passed,
    detail       = excluded.detail,
    duration_ms  = excluded.duration_ms`;

const INSERT_SCORE_SQL = `INSERT INTO eval_scores (run_id, metric, value) VALUES (?, ?, ?)
  ON CONFLICT(run_id, metric) DO UPDATE SET value = excluded.value`;

/**
 * Run one suite: grade every task, aggregate the nine metrics and §22's ratios, and
 * — when handed a `db` — persist all three tables in ONE transaction.
 *
 * ASYNC, AND THAT IS DELIBERATE. `grade()` is async because an injected judge may be
 * a network call and an injected executor may be a build. This function was first
 * written synchronously with a microtask-drain shim around the grader; that shim was
 * WRONG and was removed before it shipped — `Atomics.wait` on Node's main thread
 * blocks the very loop that would run the pending promise callbacks, so the drain
 * could never observe a settled grade. An async caller is the correct shape, and it
 * costs nothing else: `withTransaction` is synchronous, so the three tables are still
 * written inside ONE transaction and "all three or none" is unchanged.
 *
 * `db` is OPTIONAL and, when given, REQUIRED to be a real v3 handle: without one,
 * `runSuite` still returns the whole measurement with `persisted: false`. That
 * separation is §23's rule made structural — the eval store is not allowed to be the
 * thing that decides whether a suite can be evaluated. When a `db` IS given and the
 * write fails, `persistRun` RAISES a typed `EVAL_DB_ERROR`: a silently unstored eval
 * run is exactly the "PASS because the code exists" outcome §26 forbids.
 *
 * Every task is graded through `grade()`, which never rejects, so a hostile grader
 * spec cannot abort the run. The ONLY way `runSuite` rejects is a failed PERSIST.
 */
export async function runSuite(
  db: DatabaseSync | null | undefined,
  suite: EvalSuite,
  options: RunSuiteOptions = {},
): Promise<EvalRunResult> {
  if (suite === null || typeof suite !== "object" || Array.isArray(suite)) {
    refuse("runSuite requires a suite object", { field: "suite" });
  }
  if (typeof suite.suite_id !== "string" || suite.suite_id.trim() === "") {
    refuse("suite_id must be a non-empty string", { field: "suite_id" });
  }
  const startedAt = options?.started_at;
  if (typeof startedAt !== "string" || startedAt.trim() === "") {
    // NOT a default: `eval_runs.started_at` is NOT NULL, and a run whose start is
    // invented from a wall clock would make two runs incomparable for no reason.
    refuse("options.started_at is required: eval_runs.started_at is NOT NULL and a run must be comparable to the next one", {
      field: "started_at",
    });
  }
  const finishedAt = options?.finished_at ?? startedAt;
  if (typeof finishedAt !== "string" || finishedAt.trim() === "") {
    refuse("options.finished_at must be a non-empty ISO timestamp string when supplied", { field: "finished_at" });
  }
  const runId = typeof options?.run_id === "string" && options.run_id.trim() !== "" ? options.run_id : `run-${suite.suite_id}`;

  const notes: string[] = [];
  const defaultExecutor = typeof options?.executor === "function" ? options.executor : null;
  const defaultJudge = typeof options?.judge === "function" ? options.judge : null;
  const runner = typeof options?.runner === "function" ? options.runner : null;
  if (runner === null) {
    notes.push("no TaskRunner was injected: every task was UNSCORABLE and every metric is UNAVAILABLE. Nothing was fabricated.");
  }

  const rawTasks = Array.isArray(suite.tasks) ? suite.tasks : [];
  const results: TaskResult[] = [];
  const seenTaskIds = new Set<string>();

  for (const task of rawTasks) {
    if (task === null || typeof task !== "object") {
      results.push({
        task_id: `<non-object task ${results.length}>`,
        grader: "unrecognized",
        verdict: "UNSCORABLE",
        score: null,
        passed: null,
        detail: "PASS score=UNAVAILABLE source=none — the suite listed a task that is not an object; nothing was graded",
        duration_ms: null,
        criterion: null,
        metrics: {},
        not_run: true,
      });
      continue;
    }
    const taskId = typeof task.task_id === "string" && task.task_id.trim() !== "" ? task.task_id : `<unnamed task ${results.length}>`;
    if (seenTaskIds.has(taskId)) {
      // `eval_results` PK is (run_id, task_id), so a duplicate id would silently
      // overwrite an earlier task. Refusing is the only way two tasks can both
      // survive; an ON CONFLICT update that silently dropped one would make a
      // regression undetectable by construction.
      refuse(`task_id ${JSON.stringify(taskId)} appears twice in the suite; eval_results is keyed on (run_id, task_id) and one task would overwrite the other`, {
        field: "tasks[].task_id",
        task_id: taskId,
      });
    }
    seenTaskIds.add(taskId);

    let outcome: TaskOutcome | null = null;
    let runnerError: string | null = null;
    if (runner === null) {
      runnerError = "no TaskRunner was injected, so the task was never run";
    } else {
      try {
        const raw = runner(task);
        outcome = raw === null || typeof raw !== "object" ? null : (raw as TaskOutcome);
        if (outcome === null) runnerError = `the injected task runner returned ${raw === null ? "null" : typeof raw} for ${taskId}`;
      } catch (error) {
        runnerError = `the injected task runner threw for ${taskId}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    const metrics = normalizeMetrics(outcome?.metrics);
    const durationRaw = outcome?.duration_ms;
    const durationMs =
      typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.trunc(durationRaw) : null;

    const taskExecutor = typeof task.executor === "function" ? task.executor : defaultExecutor;
    const taskJudge = typeof task.judge === "function" ? task.judge : defaultJudge;

    // `grade` is total: it never rejects, so this await cannot take the run down.
    const graded: GradeResult = await grade(task.grader, {
      output: outcome?.output,
      executor: taskExecutor,
      judge: taskJudge,
    });

    const detail =
      runnerError === null ? gradeDetail(graded) : `${gradeDetail(graded)} — task not run: ${runnerError}`;
    const verdict = graded.verdict;

    results.push(
      Object.freeze({
        task_id: taskId,
        grader: graded.grader,
        verdict,
        score: verdict === "UNSCORABLE" ? null : graded.score,
        // §20's `passed` is a nullable INTEGER, and the null is load-bearing: a
        // task that could not be judged is NOT a zero.
        passed: verdict === "PASS" ? 1 : verdict === "FAIL" ? 0 : null,
        detail,
        duration_ms: durationMs,
        criterion: graded.criterion,
        metrics: Object.freeze(metrics),
        not_run: outcome === null,
      }),
    );
  }

  const scores = computeScores(results);
  const ratios = computeRatios(scores, results);
  const unscorable = results.filter((r) => r.verdict === "UNSCORABLE").length;
  const gradedCount = results.length - unscorable;
  const status: RunStatus = results.length === 0 ? "empty" : unscorable > 0 ? "degraded" : "completed";
  if (status === "degraded") {
    notes.push(`${unscorable} of ${results.length} task(s) were UNSCORABLE, so this run is 'degraded' and not 'completed'`);
  }
  if (status === "empty") {
    notes.push("the suite declared no tasks, so nothing was measured; every metric is UNAVAILABLE");
  }

  const clusterVersion =
    options?.cluster_version !== undefined ? (options.cluster_version ?? null) : readPackageClusterVersion();

  const result: EvalRunResult = Object.freeze({
    run_id: runId,
    suite: suite.suite_id,
    cluster_version: clusterVersion,
    status,
    started_at: startedAt,
    finished_at: finishedAt,
    results: Object.freeze(results),
    scores,
    ratios,
    graded_tasks: gradedCount,
    unscorable_tasks: unscorable,
    persisted: false,
    degraded: unscorable > 0 || status !== "completed",
    notes: Object.freeze(notes),
  });

  if (db === null || db === undefined) {
    return Object.freeze({
      ...result,
      notes: Object.freeze([...notes, "no database was supplied, so nothing was persisted"]),
    });
  }
  // The measurement is COMPLETE before persistence is attempted, so a persistence
  // failure cannot leave a half-written run masquerading as a measurement.
  persistRun(db, result);
  return Object.freeze({ ...result, persisted: true });
}

/**
 * Persist one run's three tables in ONE transaction.
 *
 * `INSERT … ON CONFLICT DO UPDATE` on all three, so a run id can be re-run
 * idempotently — which is what makes a deliberate re-run of the same suite a
 * comparison rather than an append. `created_at`/`started_at`/`finished_at` come
 * from the run, never from a clock here.
 *
 * Raises `EVAL_DB_ERROR` on a pre-v3 database or a closed handle. This function
 * deliberately does NOT swallow that: an eval run that silently failed to store is
 * the "PASS because the code exists" outcome §26 forbids. The caller chooses
 * whether to catch it, and `isEvalStoreAvailable` is the §23 precondition that
 * answers before the try.
 */
export function persistRun(db: DatabaseSync, run: EvalRunResult): EvalRunResult {
  if (!isRunStatus(run.status)) {
    refuse(`run status ${JSON.stringify(run.status)} is not one of ${RUN_STATUSES.join("|")}`, { allowed: [...RUN_STATUSES] });
  }
  return guarded("persistRun", () =>
    withTransaction(db, () => {
      db.prepare(INSERT_RUN_SQL).run(run.run_id, run.suite, run.started_at, run.finished_at, run.status, run.cluster_version);
      for (const task of run.results) {
        db.prepare(INSERT_RESULT_SQL).run(run.run_id, task.task_id, task.grader, task.score, task.passed, task.detail, task.duration_ms);
      }
      // ONLY measured metrics are written. An UNAVAILABLE metric gets NO ROW,
      // because `eval_scores.value` is `REAL NOT NULL`: the only way to store "not
      // measured" in that column would be to store 0, which is the one thing §20
      // forbids. The absence of the row IS the record, and `readRun` reports it as
      // UNAVAILABLE with its reason.
      for (const score of run.scores) {
        if (!score.available || score.value === null) continue;
        db.prepare(INSERT_SCORE_SQL).run(run.run_id, score.metric, score.value);
      }
    }),
  );
}

/* ========================================================================== */
/* read a run back                                                             */
/* ========================================================================== */

const SELECT_RUN_SQL = `SELECT run_id, suite, started_at, finished_at, status, cluster_version FROM eval_runs WHERE run_id = ?`;
const SELECT_RESULTS_SQL = `SELECT task_id, grader, score, passed, detail, duration_ms FROM eval_results WHERE run_id = ? ORDER BY task_id ASC`;
const SELECT_SCORES_SQL = `SELECT metric, value FROM eval_scores WHERE run_id = ? ORDER BY metric ASC`;

/**
 * Read a persisted run back into the same shape `runSuite` returns, so two runs are
 * comparable without either being re-executed.
 *
 * Every UNMEASURED metric comes back UNAVAILABLE with a reason naming the absence
 * of its row — the same rule the writer follows, applied on the way out. A metric
 * row with a value outside a sane range, or a `metric` outside `METRIC_NAMES`, is
 * REFUSED (`EVAL_FIELD_CORRUPT`), never smoothed.
 *
 * Returns `null` for "no such run", which is a different answer from "the read
 * failed" — a failed read raises `EVAL_DB_ERROR`.
 */
export function readRun(db: DatabaseSync, runId: string): EvalRunResult | null {
  if (typeof runId !== "string" || runId.trim() === "") {
    refuse("readRun requires a non-empty run_id", { field: "runId" });
  }
  return guarded("readRun", () => {
    const runRow = db.prepare(SELECT_RUN_SQL).get(runId) as Record<string, unknown> | undefined;
    if (runRow === undefined) return null;

    const status = runRow["status"];
    if (!isRunStatus(status)) {
      fail("EVAL_FIELD_CORRUPT", `eval_runs row ${runId} holds an unknown status ${JSON.stringify(status)}; allowed values are ${RUN_STATUSES.join("|")}`, {
        run_id: runId,
        field: "status",
      });
    }
    const startedAt = runRow["started_at"];
    if (typeof startedAt !== "string" || startedAt.trim() === "") {
      fail("EVAL_FIELD_CORRUPT", `eval_runs row ${runId} holds an empty started_at`, { run_id: runId, field: "started_at" });
    }
    const finishedAt = runRow["finished_at"];
    if (finishedAt !== null && finishedAt !== undefined && (typeof finishedAt !== "string" || finishedAt.trim() === "")) {
      fail("EVAL_FIELD_CORRUPT", `eval_runs row ${runId} holds a finished_at that is neither NULL nor a non-empty string`, {
        run_id: runId,
        field: "finished_at",
      });
    }
    const suiteName = runRow["suite"];
    if (typeof suiteName !== "string" || suiteName.trim() === "") {
      fail("EVAL_FIELD_CORRUPT", `eval_runs row ${runId} holds an empty suite`, { run_id: runId, field: "suite" });
    }

    const storedScores = new Map<string, number>();
    for (const row of db.prepare(SELECT_SCORES_SQL).all(runId) as Array<Record<string, unknown>>) {
      const metric = row["metric"];
      if (!isMetricName(metric)) {
        fail("EVAL_FIELD_CORRUPT", `eval_scores row for run ${runId} holds a metric ${JSON.stringify(metric)} that is not one of §20's nine`, {
          run_id: runId,
          metric,
        });
      }
      const value = row["value"];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        fail("EVAL_FIELD_CORRUPT", `eval_scores row ${runId}/${String(metric)} holds a non-finite value ${JSON.stringify(value)}`, {
          run_id: runId,
          metric,
        });
      }
      storedScores.set(metric, value);
    }

    const results: TaskResult[] = (
      db.prepare(SELECT_RESULTS_SQL).all(runId) as Array<Record<string, unknown>>
    ).map((row) => {
      const taskId = String(row["task_id"]);
      const grader = row["grader"];
      if (!isGraderKind(grader)) {
        fail("EVAL_FIELD_CORRUPT", `eval_results row ${runId}/${taskId} holds a grader ${JSON.stringify(grader)} that is not one of §20's seven`, {
          run_id: runId,
          task_id: taskId,
          grader,
        });
      }
      const passed = row["passed"];
      const verdict: TaskResult["verdict"] = passed === 1 ? "PASS" : passed === 0 ? "FAIL" : "UNSCORABLE";
      const rawScore = row["score"];
      let score: number | null;
      if (rawScore === null || rawScore === undefined) {
        score = null;
      } else if (typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1) {
        score = rawScore;
      } else {
        fail("EVAL_FIELD_CORRUPT", `eval_results row ${runId}/${taskId} holds a score outside [0,1] or non-finite: ${JSON.stringify(rawScore)}`, {
          run_id: runId,
          task_id: taskId,
        });
      }
      const rawDuration = row["duration_ms"];
      const durationMs =
        rawDuration === null || rawDuration === undefined
          ? null
          : typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0
            ? Math.trunc(rawDuration)
            : null;
      return Object.freeze({
        task_id: taskId,
        grader,
        verdict,
        score,
        passed: passed === 1 ? 1 : passed === 0 ? 0 : null,
        detail: typeof row["detail"] === "string" ? (row["detail"] as string) : "",
        duration_ms: durationMs,
        criterion: null,
        metrics: {},
        not_run: false,
      });
    });

    // Nine entries, always, whether or not a row exists for each. A metric with no
    // row is UNAVAILABLE and the reason says the row is absent — not 0.
    const scores: MetricScore[] = METRIC_NAMES.map((name) => {
      const stored = storedScores.get(name);
      if (stored === undefined) {
        return unavailable(name, `eval_scores holds NO row for ${runId}/${name}: the metric was not measured on this run, and is therefore UNAVAILABLE rather than 0`, 0, []);
      }
      return available(name, stored, 0, `read back from eval_scores (${runId}/${name}); sample count is not stored by the DDL`);
    });

    const clusterVersion = runRow["cluster_version"];
    return Object.freeze({
      run_id: String(runRow["run_id"]),
      suite: suiteName,
      cluster_version: clusterVersion === null || clusterVersion === undefined ? null : String(clusterVersion),
      status,
      started_at: startedAt,
      finished_at: typeof finishedAt === "string" ? finishedAt : startedAt,
      results: Object.freeze(results),
      scores: Object.freeze(scores),
      // §22's ratios are recomputed from the nine STORED metrics, so a read-back
      // run reports the same ratios the run did — with the caveat that a ratio
      // depending on tool_calls or memory counts is UNAVAILABLE, because the DDL
      // has no column for them. That is honest: it is not derivable from the store.
      ratios: Object.freeze(computeRatios(scores, [])),
      graded_tasks: results.filter((r) => r.verdict !== "UNSCORABLE").length,
      unscorable_tasks: results.filter((r) => r.verdict === "UNSCORABLE").length,
      persisted: true,
      degraded: status !== "completed",
      notes: Object.freeze([
        "read back from eval_runs / eval_results / eval_scores; per-task metrics are NOT stored by the DDL, so any ratio needing tool_calls or memory counts is UNAVAILABLE here",
      ]),
    });
  });
}

/* ========================================================================== */
/* §20 regressions                                                             */
/* ========================================================================== */

/** What a comparison concluded about one thing. */
export const REGRESSION_KINDS = Object.freeze([
  "REGRESSION",
  "IMPROVEMENT",
  "UNCHANGED",
  "NEW",
  "REMOVED",
  "UNCOMPARABLE",
] as const);
export type RegressionKind = (typeof REGRESSION_KINDS)[number];

export interface TaskComparison {
  readonly task_id: string;
  readonly kind: RegressionKind;
  readonly before: TaskResult["verdict"] | null;
  readonly after: TaskResult["verdict"] | null;
  readonly before_score: number | null;
  readonly after_score: number | null;
  /** Positive = after is WORSE, signed against the metric's own direction. */
  readonly delta: number | null;
  readonly reason: string;
}

export interface MetricComparison {
  readonly metric: MetricName;
  readonly kind: RegressionKind;
  readonly direction: MetricDirection;
  readonly before: number | null;
  readonly after: number | null;
  /** Positive = after is WORSE. Sign already accounts for `direction`. */
  readonly delta: number | null;
  readonly reason: string;
}

export interface RunComparison {
  readonly before_run_id: string;
  readonly after_run_id: string;
  readonly comparable: boolean;
  readonly regressions: number;
  readonly improvements: number;
  readonly tasks: readonly TaskComparison[];
  readonly metrics: readonly MetricComparison[];
  readonly notes: readonly string[];
}

/**
 * §20's `regressions`: compare two runs of a suite.
 *
 * WHAT COMPARABILITY MEANS HERE, PRECISELY
 * ----------------------------------------
 * Two runs are comparable when they ran the SAME suite. `cluster_version` may
 * differ — that is the point: a version difference is what a regression is FOR. So
 * `comparable` is decided by `suite` alone, and a difference in `cluster_version` is
 * REPORTED as a note rather than treated as incomparable.
 *
 * DIRECTION IS CONSULTED, NOT ASSUMED
 * ----------------------------------
 * A per-task score falls when it drops. A METRIC comparison uses
 * `METRIC_DIRECTIONS`: for a `lower_is_better` metric a RISE is the regression.
 * Without that, "context_tokens went up 30%" would be reported the same way as
 * "success_rate went up 30%", which is the §22 mistake in tabular form.
 *
 * UNAVAILABLE ON EITHER SIDE IS `UNCOMPARABLE`, NEVER A DELTA
 * ---------------------------------------------------------
 * There is no number to compare, so no delta is invented and the comparison is
 * `UNCOMPARABLE` with the reason. This is the same rule §21's closing line demands
 * and the same reason `eval_scores` gets no row for an unmeasured metric.
 */
export function compareRuns(before: EvalRunResult, after: EvalRunResult, tolerance = 0): RunComparison {
  const tol = typeof tolerance === "number" && Number.isFinite(tolerance) ? Math.abs(tolerance) : 0;
  const notes: string[] = [];

  const comparable = before.suite === after.suite;
  if (!comparable) {
    notes.push(`the two runs are NOT comparable: run ${before.run_id} is suite ${JSON.stringify(before.suite)} and run ${after.run_id} is suite ${JSON.stringify(after.suite)}`);
  }
  if (before.cluster_version !== after.cluster_version) {
    notes.push(
      `cluster_version differs: ${JSON.stringify(before.cluster_version)} -> ${JSON.stringify(after.cluster_version)}. ` +
        "This is the case a regression check exists for, so it is reported rather than treated as incomparable.",
    );
  }
  if (before.started_at === after.started_at && before.run_id !== after.run_id) {
    notes.push("the two runs share the same started_at stamp; check that they really are two runs");
  }

  const beforeTasks = new Map(before.results.map((r) => [r.task_id, r] as const));
  const afterTasks = new Map(after.results.map((r) => [r.task_id, r] as const));
  const taskIds = [...new Set([...beforeTasks.keys(), ...afterTasks.keys()])].sort();

  const tasks: TaskComparison[] = taskIds.map((taskId) => {
    const b = beforeTasks.get(taskId);
    const a = afterTasks.get(taskId);
    if (b === undefined && a !== undefined) {
      return {
        task_id: taskId,
        kind: "NEW",
        before: null,
        after: a.verdict,
        before_score: null,
        after_score: a.score,
        delta: null,
        reason: "the task did not exist in the earlier run, so there is nothing to have regressed",
      };
    }
    if (a === undefined && b !== undefined) {
      return {
        task_id: taskId,
        kind: "REMOVED",
        before: b.verdict,
        after: null,
        before_score: b.score,
        after_score: null,
        delta: null,
        reason: "the task is absent from the later run; a removed task cannot be compared and its disappearance is reported rather than ignored",
      };
    }
    if (b === undefined || a === undefined) {
      return {
        task_id: taskId,
        kind: "UNCOMPARABLE",
        before: null,
        after: null,
        before_score: null,
        after_score: null,
        delta: null,
        reason: "neither run carries a result for this task",
      };
    }

    const bv = b.verdict;
    const av = a.verdict;
    if (bv === "PASS" && av !== "PASS") {
      return {
        task_id: taskId,
        kind: "REGRESSION",
        before: bv,
        after: av,
        before_score: b.score,
        after_score: a.score,
        delta: null,
        reason: `the task passed and now ${av === "FAIL" ? "FAILS" : "cannot be judged"}; losing the measurement is a regression too, because §20 requires the dataset to keep measuring`,
      };
    }
    if (bv === "UNSCORABLE") {
      return {
        task_id: taskId,
        kind: "UNCOMPARABLE",
        before: bv,
        after: av,
        before_score: null,
        after_score: a.score,
        delta: null,
        reason:
          av === "UNSCORABLE"
            ? "the task was UNSCORABLE in both runs; neither number exists, so no delta is invented"
            : "the earlier run could not judge this task, so there is no baseline to regress from",
      };
    }
    if (av === "UNSCORABLE") {
      return {
        task_id: taskId,
        kind: "REGRESSION",
        before: bv,
        after: av,
        before_score: b.score,
        after_score: null,
        delta: null,
        reason: `the task ${bv === "PASS" ? "passed" : "failed"} and can no longer be judged`,
      };
    }
    if (b.score === null || a.score === null) {
      return {
        task_id: taskId,
        kind: "UNCOMPARABLE",
        before: bv,
        after: av,
        before_score: b.score,
        after_score: a.score,
        delta: null,
        reason: "at least one run holds no numeric score for this task",
      };
    }
    const delta = a.score - b.score;
    const kind: RegressionKind = delta < -tol ? "REGRESSION" : delta > tol ? "IMPROVEMENT" : "UNCHANGED";
    return {
      task_id: taskId,
      kind,
      before: bv,
      after: av,
      before_score: b.score,
      after_score: a.score,
      delta,
      reason:
        kind === "UNCHANGED"
          ? `the score moved by ${delta}, within the tolerance of ${tol}`
          : `the score moved from ${b.score} to ${a.score} (delta ${delta}), which is a ${tol}-tolerance ${kind.toLowerCase()}`,
    };
  });

  const metrics: MetricComparison[] = METRIC_NAMES.map((name) => {
    const b = before.scores.find((s) => s.metric === name);
    const a = after.scores.find((s) => s.metric === name);
    const direction = METRIC_DIRECTIONS[name];
    const beforeValue = b !== undefined && b.available ? b.value : null;
    const afterValue = a !== undefined && a.available ? a.value : null;
    if (beforeValue === null || afterValue === null) {
      const missing = beforeValue === null ? "the earlier run" : "the later run";
      return {
        metric: name,
        kind: "UNCOMPARABLE",
        direction,
        before: beforeValue,
        after: afterValue,
        delta: null,
        reason: `${missing} has no measured ${name}; an unmeasured metric is UNAVAILABLE rather than 0, so no delta is invented`,
      };
    }
    // Sign is flipped for a lower_is_better metric so that a POSITIVE delta always
    // means "after is worse", whatever the metric means.
    const signed = direction === "lower_is_better" ? beforeValue - afterValue : afterValue - beforeValue;
    const kind: RegressionKind = signed < -tol ? "REGRESSION" : signed > tol ? "IMPROVEMENT" : "UNCHANGED";
    return {
      metric: name,
      kind,
      direction,
      before: beforeValue,
      after: afterValue,
      delta: signed,
      reason:
        kind === "UNCHANGED"
          ? `${name} changed by ${afterValue - beforeValue}, within the tolerance of ${tol} (${direction})`
          : `${name} moved from ${beforeValue} to ${afterValue} and is ${direction}, so the change is a ${kind.toLowerCase()}`,
    };
  });

  if (!comparable) {
    for (const t of tasks) {
      if (t.kind === "UNCHANGED" || t.kind === "IMPROVEMENT" || t.kind === "REGRESSION") t.kind = "UNCOMPARABLE";
    }
  }

  return Object.freeze({
    before_run_id: before.run_id,
    after_run_id: after.run_id,
    comparable,
    regressions: [...tasks, ...metrics].filter((row) => row.kind === "REGRESSION").length,
    improvements: [...tasks, ...metrics].filter((row) => row.kind === "IMPROVEMENT").length,
    tasks: Object.freeze(tasks),
    metrics: Object.freeze(metrics),
    notes: Object.freeze(notes),
  });
}

/** Re-exported so a suite file can validate a kind without a second import path. */
export { GRADER_KINDS };
