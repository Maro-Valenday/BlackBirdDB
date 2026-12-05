/**
 * §20 EVAL DATASET — the graders (TASK.md §20; SPEC-3.0-CLUSTER.md §4 order 17).
 *
 * §20 ASKS FOR, VERBATIM
 * ----------------------
 *     Поддержать типы grader:
 *         exact match
 *         regex
 *         JSON/schema
 *         test result
 *         compiler result
 *         custom script
 *         LLM judge
 *
 * SEVEN KINDS, NO MORE AND NO FEWER
 * ---------------------------------
 * `GRADER_KINDS` is that list, in §20's order, frozen at runtime. It is CLOSED: an
 * eighth kind is not a new capability, it is a data bug, and a grader that is not
 * in this list is UNSCORABLE rather than silently accepted.
 *
 * THE ONE DISTINCTION THIS MODULE EXISTS TO KEEP
 * ----------------------------------------------
 * §20 does not say it, and it is the easiest thing in the whole file to get wrong:
 *
 *     FAILED        = we ran the grader and the answer did not meet the bar
 *     UNSCORABLE    = we never got to judge
 *
 * These are not the same event and collapsing them is the failure mode that makes
 * an eval harness lie. A suite where the answer is "we could not judge anything"
 * must not read as a suite that failed everything, and it must not read as a suite
 * that passed everything either. So the verdict is THREE-valued, `score` is
 * `number | null` with `null` for every UNSCORABLE, and every route into
 * UNSCORABLE says in words what was missing:
 *
 *     - an unknown / missing / non-string grader kind
 *     - no output supplied for a grader that grades an OUTPUT
 *     - a regex that will not compile (no matcher could be built, so nothing ran)
 *     - an executor-backed kind reached with NO executor injected
 *     - `custom_script` with no declared `expect_exit_code` (a script that was
 *       never told what success looks like has told us nothing)
 *     - an `llm_judge` reached with NO judge adapter
 *     - an injected executor / judge that THREW
 *     - an injected executor / judge that returned something unusable
 *     - a judge score that is not a finite number in [0,1] (refused, NOT clamped)
 *
 * No code path in this file produces PASS without evidence behind it, and no code
 * path produces a score for a verdict that was not reached.
 *
 * WHY test_result / compiler_result / custom_script ARE AN INJECTED EXECUTOR
 * -------------------------------------------------------------------------
 * Measured on this host: there is no build system, no compiler and no arbitrary
 * test runner available to a library function, and nothing in this repository
 * may open a socket or spawn a process (SPEC §5 rule 2, TASK §25). So these three
 * kinds are expressed as (command, args, expectation) plus a CALLER-INJECTED
 * `GraderExecutor`. This file does NOT import `node:child_process`, does NOT
 * import `node:net`, and does NOT contain a path that reaches either.
 *
 * That is not only a host limitation, it is the honest design: the exit code that
 * decides PASS/FAIL is the one the caller's own runner returned, so the test can
 * prove which invocation produced it.
 *
 * WHAT SEPARATES THE THREE EXECUTOR KINDS, PRECISELY
 * --------------------------------------------------
 * All three take their verdict from the same evidence (the injected executor's
 * exit code). They differ in which output PREDICATE each one evaluates by default,
 * and in what happens when no expectation was declared:
 *
 *   test_result      exit code only, unless `expect_stdout` is given.
 *   compiler_result  exit code AND no `diagnostic_pattern` match in the output.
 *                    The DEFAULT pattern is a compiler-diagnostic line shape
 *                    (`path:line:col: error: ...`). That default is a heuristic on
 *                    TEXT SHAPE: nothing on this host has run a compiler, so no
 *                    claim is made about any compiler's actual output format. A
 *                    caller passes `diagnostic_pattern: null` to switch it off.
 *   custom_script    NEITHER predicate by default, and `expect_exit_code` is
 *                    REQUIRED. A script nobody told what success looks like is
 *                    UNSCORABLE, never a PASS on exit code 0.
 *
 * WHY llm_judge IS AN INJECTED ADAPTER AND WHY THE DEFAULT IS UNSCORABLE
 * ---------------------------------------------------------------------
 * Nothing in this repository has ever contacted a model: there is no HTTP client,
 * no provider SDK and no credential (SPEC §5 rule 7). So this file must not, and
 * does not, assert what any real model would answer. `llm_judge` takes an injected
 * `JudgeAdapter`; with none injected the grade is UNSCORABLE and SAYS SO. There is
 * no default judge, no stub score, and no "assume the model agrees" path.
 *
 * §22 IS NOT A GRADER'S BUSINESS BUT IT IS A GRADER'S TRAP
 * --------------------------------------------------------
 * §22 forbids optimising "more is better". A grader that rewards a longer answer
 * would be exactly that. So `exact_match` and `regex` are PASS/FAIL on a stated
 * expectation, never a similarity score that grows with length, and `json_schema`
 * is PASS/FAIL on violations. The RATIO metrics §22 actually asks for are computed
 * in `harness.ts`, from measured observations, and are reported only when measured.
 *
 * PURE (SPEC §5 rule 3)
 * ---------------------
 * No database, no clock, no randomness, no module-level mutable state, no
 * `process.env` read. Every injected dependency arrives as an argument. `grade` is
 * TOTAL: it never rejects, never throws and never returns an object whose
 * `verdict` is not one of the three.
 *
 * TypeScript under Node's native type stripping: no `enum`, no `namespace`, no
 * `declare`, no parameter properties. Closed vocabularies are `const` tuples plus
 * union types.
 */

import type { MiniSchema } from "../verify.ts";
import { unsupportedKeys, validateAgainstSchema } from "../verify.ts";
import type { ExecutorResult } from "../verify.ts";

/* ========================================================================== */
/* §20 the seven grader kinds                                                  */
/* ========================================================================== */

const GRADER_KIND_LIST = [
  "exact_match",
  "regex",
  "json_schema",
  "test_result",
  "compiler_result",
  "custom_script",
  "llm_judge",
] as const;
export type GraderKind = (typeof GRADER_KIND_LIST)[number];
/** Frozen at runtime: `as const` types the tuple but does NOT freeze the array. */
export const GRADER_KINDS: readonly GraderKind[] = Object.freeze(GRADER_KIND_LIST);

/** Total membership test. Never throws, for any input including `null`. */
export function isGraderKind(value: unknown): value is GraderKind {
  return typeof value === "string" && (GRADER_KINDS as readonly string[]).includes(value);
}

/**
 * Where each kind gets its evidence. Exported so a suite can be checked for
 * missing dependencies BEFORE it runs, instead of discovering them as UNSCORABLE
 * rows afterwards.
 */
export const GRADER_KIND_EVIDENCE: Readonly<Record<GraderKind, string>> = Object.freeze({
  exact_match: "the graded output text",
  regex: "the graded output text",
  json_schema: "the graded output, parsed in-process",
  test_result: "an injected CommandExecutor",
  compiler_result: "an injected CommandExecutor",
  custom_script: "an injected CommandExecutor",
  llm_judge: "an injected JudgeAdapter",
});

/* ========================================================================== */
/* the three-valued verdict                                                    */
/* ========================================================================== */

/**
 * `PASS` | `FAIL` | `UNSCORABLE`.
 *
 * UNSCORABLE is NOT a synonym for FAIL and NOT a synonym for PASS. It means
 * exactly one thing: *we could not judge*. Every route into it is named in the
 * file header.
 */
export const GRADE_VERDICTS = Object.freeze(["PASS", "FAIL", "UNSCORABLE"] as const);
export type GradeVerdict = (typeof GRADE_VERDICTS)[number];

export function isGradeVerdict(value: unknown): value is GradeVerdict {
  return typeof value === "string" && (GRADE_VERDICTS as readonly string[]).includes(value);
}

/**
 * Where a score came from — §26 "no feature is PASS because the code exists".
 *
 * `judge_passed_boolean` exists so a caller can tell a REAL graded score (in [0,1])
 * from a boolean the judge returned restated as 1 or 0. Both are honest numbers;
 * only one of them is a graded quantity, and the distinction must survive into the
 * stored `eval_results.detail`.
 */
export const GRADE_SCORE_SOURCES = Object.freeze([
  "none",
  "exact_equality",
  "regex_match",
  "schema_violations",
  "exit_code",
  "judge_score",
  "judge_passed_boolean",
] as const);
export type GradeScoreSource = (typeof GRADE_SCORE_SOURCES)[number];

/* ========================================================================== */
/* the grader specs                                                            */
/* ========================================================================== */

interface GraderSpecBase {
  /** What this grader is checking. Free text; stored with the result. */
  readonly criterion?: string | undefined;
}

/** §20 `exact match`: the whole output equals the expectation. */
export interface ExactMatchSpec extends GraderSpecBase {
  readonly kind: "exact_match";
  readonly expected: string;
  /** Compare case-insensitively. Default false. */
  readonly ignore_case?: boolean | undefined;
  /** Trim both sides before comparing. Default false. */
  readonly trim?: boolean | undefined;
}

/**
 * §20 `regex`: the output matches a pattern.
 *
 * A pattern that will not compile is UNSCORABLE, not FAIL: no matcher could be
 * built, so nothing was measured. Built FRESH on every call with a single
 * `.test()` invocation, so there is no `lastIndex` state to leak between calls.
 */
export interface RegexSpec extends GraderSpecBase {
  readonly kind: "regex";
  readonly pattern: string;
  /** Standard JS flags. Invalid flags are a construction failure, same as above. */
  readonly flags?: string | undefined;
}

/**
 * §20 `JSON/schema`.
 *
 * The schema is the SAME `MiniSchema` subset `cluster/verify.ts` already enforces,
 * imported rather than reimplemented: a second JSON-schema dialect in this
 * repository would be a second vocabulary for one job, and §25 forbids growing the
 * project for the sake of count. Keywords outside the subset are REPORTED through
 * `unsupportedKeys` and set `degraded: true`, exactly as `verify.ts` does.
 */
export interface JsonSchemaSpec extends GraderSpecBase {
  readonly kind: "json_schema";
  readonly schema: MiniSchema;
}

interface ExecutorGraderSpecBase extends GraderSpecBase {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | null | undefined;
}

/** §20 `test result`: the runner's exit code, plus an optional output predicate. */
export interface TestResultSpec extends ExecutorGraderSpecBase {
  readonly kind: "test_result";
  /** Exit code treated as success. Default 0. */
  readonly expect_exit_code?: number | undefined;
  /** When given, this regex must also be found in the output. Default: not used. */
  readonly expect_stdout?: string | undefined;
}

/** §20 `compiler result`: exit code AND no error diagnostic in the output. */
export interface CompilerResultSpec extends ExecutorGraderSpecBase {
  readonly kind: "compiler_result";
  /** Exit code treated as success. Default 0. */
  readonly expect_exit_code?: number | undefined;
  /** Overrides the default diagnostic-line shape. `null` switches the check off. */
  readonly diagnostic_pattern?: string | null | undefined;
}

/**
 * §20 `custom script`: an arbitrary script whose success condition the suite
 * declares. `expect_exit_code` is REQUIRED — that requirement is the whole
 * difference from `test_result` (see the file header).
 */
export interface CustomScriptSpec extends ExecutorGraderSpecBase {
  readonly kind: "custom_script";
  readonly expect_exit_code: number;
  readonly expect_stdout?: string | undefined;
}

/** §20 `LLM judge`. `criterion` is what the judge is asked to decide. */
export interface LlmJudgeSpec extends GraderSpecBase {
  readonly kind: "llm_judge";
  readonly criterion: string;
  /** Range the judge's score must fall in. Default [0,1]. Outside it is REFUSED. */
  readonly score_min?: number | undefined;
  readonly score_max?: number | undefined;
}

export type GraderSpec =
  | ExactMatchSpec
  | RegexSpec
  | JsonSchemaSpec
  | TestResultSpec
  | CompilerResultSpec
  | CustomScriptSpec
  | LlmJudgeSpec;

/* ========================================================================== */
/* the injected dependencies                                                   */
/* ========================================================================== */

/** One command the suite WANTS run. Nothing has been executed at this point. */
export interface GraderInvocation {
  readonly grader: GraderKind;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
  readonly expect_exit_code: number | null;
}

/** THE ONLY WAY A COMMAND EVER RUNS. No `node:child_process` anywhere in this file. */
export type GraderExecutor = (invocation: GraderInvocation) => ExecutorResult | Promise<ExecutorResult>;

/** What the judge is asked. Every field is a value; nothing is fetched here. */
export interface JudgeRequest {
  readonly grader: "llm_judge";
  /** What is being judged. `null` when no output was supplied. */
  readonly output: string | null;
  /** The suite's criterion, verbatim. */
  readonly criterion: string;
  /** The expectation, when the suite declared one for this judge. */
  readonly expected: string | null;
  /** Allowed score range, so a judge can report its own scale. */
  readonly score_min: number;
  readonly score_max: number;
}

/**
 * What an injected judge may answer.
 *
 * `score` is a graded quantity in the declared range. `passed` is a boolean, and a
 * boolean is a COARSER statement: it is recorded with `score_source:
 * "judge_passed_boolean"` so nobody later reads a restated 1 as a graded score.
 */
export interface JudgeReply {
  readonly score?: unknown;
  readonly passed?: unknown;
  readonly reason?: unknown;
}

/** The injected judge model. Never constructed here, never defaulted. */
export type JudgeAdapter = (request: JudgeRequest) => JudgeReply | Promise<JudgeReply>;

/** Everything `grade` may need from the outside world. Every field optional. */
export interface GradeDeps {
  /** The graded answer. A string for exact_match/regex/llm_judge; any JSON value for json_schema. */
  readonly output?: unknown;
  /** Required by test_result / compiler_result / custom_script. Absent -> UNSCORABLE. */
  readonly executor?: GraderExecutor | null | undefined;
  /** Required by llm_judge. Absent -> UNSCORABLE. */
  readonly judge?: JudgeAdapter | null | undefined;
}

/* ========================================================================== */
/* the result                                                                  */
/* ========================================================================== */

export interface GradeResult {
  /** The kind that ran, or `"unrecognized"` when the spec named none that exists. */
  readonly grader: GraderKind | "unrecognized";
  readonly verdict: GradeVerdict;
  /** A finite number in [0,1] for PASS/FAIL. `null` for EVERY UNSCORABLE. */
  readonly score: number | null;
  readonly score_source: GradeScoreSource;
  /** What was actually observed. Never fabricated, never empty on a PASS. */
  readonly evidence: readonly string[];
  /** One sentence. Never empty. */
  readonly reason: string;
  /** `true` when the grade is UNSCORABLE through a missing or failing dependency. */
  readonly degraded: boolean;
  /** The suite's criterion, echoed so a stored row names what was checked. */
  readonly criterion: string | null;
}

/* ========================================================================== */
/* small total helpers — none of these can throw                               */
/* ========================================================================== */

/**
 * Read one property without ever letting a hostile or lazy getter escape.
 *
 * A configuration object IS a dependency, and §23 says a failing dependency must
 * not become a single point of failure. Same discipline as `prompt/canonical.ts`.
 */
function readProp(target: unknown, key: string): unknown {
  if (target === null || typeof target !== "object") return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function textOf(value: unknown, limit = 240): string {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value ?? null);
  } catch {
    s = "";
  }
  if (s === undefined) s = "";
  return s.length > limit ? `${s.slice(0, limit)}…(truncated)` : s;
}

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return s === "" ? null : s;
}

/** A finite number, or `null`. Used for expectations and judge scores alike. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function criterionOf(spec: unknown): string | null {
  return trimmedOrNull(readProp(spec, "criterion"));
}

function pass(
  grader: GraderKind | "unrecognized",
  score: number,
  source: GradeScoreSource,
  reason: string,
  evidence: readonly string[],
  criterion: string | null,
): GradeResult {
  return Object.freeze({
    grader,
    verdict: "PASS",
    score,
    score_source: source,
    evidence: Object.freeze([...evidence]),
    reason,
    degraded: false,
    criterion,
  });
}

function fail(
  grader: GraderKind | "unrecognized",
  score: number,
  source: GradeScoreSource,
  reason: string,
  evidence: readonly string[],
  criterion: string | null,
): GradeResult {
  return Object.freeze({
    grader,
    verdict: "FAIL",
    score,
    score_source: source,
    evidence: Object.freeze([...evidence]),
    reason,
    degraded: false,
    criterion,
  });
}

/**
 * UNSCORABLE. Always `score: null`, always `score_source: "none"`.
 *
 * `degraded` distinguishes "the suite was incomplete" from "the suite asked for
 * something impossible" — both are UNSCORABLE, but only one of them is a missing
 * dependency the caller can fix by injecting something.
 */
function unscorable(
  grader: GraderKind | "unrecognized",
  reason: string,
  evidence: readonly string[],
  criterion: string | null,
  degraded = true,
): GradeResult {
  return Object.freeze({
    grader,
    verdict: "UNSCORABLE",
    score: null,
    score_source: "none",
    evidence: Object.freeze([...evidence]),
    reason,
    degraded,
    criterion,
  });
}

/* ========================================================================== */
/* in-process graders                                                          */
/* ========================================================================== */

/** The graded output as a string, or `null` when there is nothing to grade. */
function gradedText(output: unknown): string | null {
  return typeof output === "string" ? output : null;
}

function gradeExactMatch(spec: unknown, output: unknown, criterion: string | null): GradeResult {
  const text = gradedText(output);
  if (text === null) {
    return unscorable(
      "exact_match",
      `exact_match needs the graded output as a string and ${output === undefined ? "none was supplied" : `a ${typeof output} was supplied`}; nothing was compared`,
      [],
      criterion,
    );
  }
  const rawExpected = readProp(spec, "expected");
  if (typeof rawExpected !== "string") {
    return unscorable(
      "exact_match",
      `exact_match must declare an \`expected\` string and this one declares ${textOf(rawExpected, 40)}; there is no expectation to compare against`,
      [],
      criterion,
      false,
    );
  }
  const ignoreCase = readProp(spec, "ignore_case") === true;
  const doTrim = readProp(spec, "trim") === true;
  const left = doTrim ? text.trim() : text;
  const right = doTrim ? rawExpected.trim() : rawExpected;
  const a = ignoreCase ? left.toLowerCase() : left;
  const b = ignoreCase ? right.toLowerCase() : right;
  const evidence = [
    `output length: ${Array.from(left).length} code points`,
    `expected length: ${Array.from(right).length} code points`,
    `ignore_case: ${ignoreCase}`,
    `trim: ${doTrim}`,
    `output: ${textOf(left, 120)}`,
  ];
  return a === b
    ? pass("exact_match", 1, "exact_equality", "exact_match found the output equal to the expectation", evidence, criterion)
    : fail("exact_match", 0, "exact_equality", "exact_match found the output different from the expectation", evidence, criterion);
}

function gradeRegex(spec: unknown, output: unknown, criterion: string | null): GradeResult {
  const text = gradedText(output);
  if (text === null) {
    return unscorable(
      "regex",
      `regex needs the graded output as a string and ${output === undefined ? "none was supplied" : `a ${typeof output} was supplied`}; nothing was matched`,
      [],
      criterion,
    );
  }
  const rawPattern = readProp(spec, "pattern");
  if (typeof rawPattern !== "string" || rawPattern === "") {
    return unscorable(
      "regex",
      "regex must declare a non-empty `pattern` string; no matcher could be built",
      [],
      criterion,
      false,
    );
  }
  const flags = readProp(spec, "flags");
  const flagString = flags === undefined || flags === null ? "" : String(flags);
  let matcher: RegExp;
  try {
    // Fresh instance per call + exactly one .test() below: no `lastIndex` state
    // survives, so §5 rule 3 (no hidden module state) holds even with a `g` flag.
    matcher = new RegExp(rawPattern, flagString);
  } catch (error) {
    return unscorable(
      "regex",
      `regex /${rawPattern}/${flagString} did not compile (${textOf(error, 120)}); no matcher ran, so nothing was measured`,
      [`pattern that did not compile: ${textOf(rawPattern, 120)}`],
      criterion,
      false,
    );
  }
  // `matcher.test` is called exactly ONCE here, on a regex created above.
  const matched = matcher.test(text);
  const evidence = [
    `pattern: /${textOf(rawPattern, 120)}/${flagString}`,
    `output length: ${Array.from(text).length} code points`,
    `output: ${textOf(text, 120)}`,
  ];
  return matched
    ? pass("regex", 1, "regex_match", "regex found the pattern in the output", evidence, criterion)
    : fail("regex", 0, "regex_match", "regex did not find the pattern in the output", evidence, criterion);
}

/**
 * `json_schema` in-process. Reuses `verify.ts`'s `MiniSchema` enforcement.
 *
 * A JSON PARSE FAILURE is a FAIL, not an UNSCORABLE: the output existed, we read
 * it, and it is not the thing the schema describes. That is an observation, not an
 * absence of one.
 */
function gradeJsonSchema(spec: unknown, output: unknown, criterion: string | null): GradeResult {
  if (output === undefined) {
    return unscorable(
      "json_schema",
      "json_schema needs the graded output and none was supplied; there is nothing to validate",
      [],
      criterion,
    );
  }
  const schema = readProp(spec, "schema") as MiniSchema | undefined;
  if (schema === null || schema === undefined || typeof schema !== "object") {
    return unscorable(
      "json_schema",
      "json_schema must declare a `schema` object and this one declares none; there is no specification to validate against",
      [],
      criterion,
      false,
    );
  }

  let value: unknown = output;
  const evidence: string[] = [];
  if (typeof output === "string") {
    try {
      value = JSON.parse(output) as unknown;
      evidence.push("output parsed as JSON in-process");
    } catch (error) {
      return fail(
        "json_schema",
        0,
        "schema_violations",
        `json_schema could not parse the output as JSON (${textOf(error, 120)}), so it cannot satisfy a schema`,
        [...evidence, `output: ${textOf(output, 120)}`],
        criterion,
      );
    }
  } else {
    evidence.push(`output used as a structured value of type ${Array.isArray(output) ? "array" : typeof output}`);
  }

  const violations = validateAgainstSchema(value, schema);
  const unsupported = unsupportedKeys(schema);
  const all = [...evidence];
  for (const violation of violations) all.push(`violation: ${violation}`);
  if (unsupported.length > 0) {
    all.push(`not enforced (outside the MiniSchema subset verify.ts implements): ${unsupported.join(", ")}`);
  }
  if (violations.length > 0) {
    return fail(
      "json_schema",
      0,
      "schema_violations",
      `json_schema found ${violations.length} violation(s) in the output`,
      all,
      criterion,
    );
  }
  const result = pass(
    "json_schema",
    1,
    "schema_violations",
    unsupported.length > 0
      ? `json_schema found no violation, but ${unsupported.length} schema keyword(s) were outside the enforced subset`
      : "json_schema found no violation in the output",
    all,
    criterion,
  );
  if (unsupported.length === 0) return result;
  // Partial enforcement is a REPORTED degradation of this grade, never a silent one.
  return Object.freeze({ ...result, degraded: true });
}

/* ========================================================================== */
/* executor-backed graders                                                     */
/* ========================================================================== */

/**
 * The default compiler-diagnostic SHAPE.
 *
 * Stated for what it is: a text shape (`path:line:col: error: message`, and the
 * same without the column). Nothing on this host has run a compiler, so this is
 * NOT a claim about any compiler's real output format; a caller that knows its
 * compiler's format passes `diagnostic_pattern` instead.
 */
export const DEFAULT_COMPILER_DIAGNOSTIC_PATTERN = "^\\s*[^\\s:]+:\\d+(?::\\d+)?:\\s*error\\b";

interface ExecutorSetup {
  readonly invocation: GraderInvocation | null;
  readonly refusal: GradeResult | null;
}

function prepareInvocation(spec: unknown, grader: GraderKind, expectExit: number | null, criterion: string | null): ExecutorSetup {
  const command = trimmedOrNull(readProp(spec, "command"));
  if (command === null) {
    return {
      invocation: null,
      refusal: unscorable(
        grader,
        `${grader} declares no command; there is nothing to run`,
        [],
        criterion,
        false,
      ),
    };
  }
  const rawArgs = readProp(spec, "args");
  const args = Array.isArray(rawArgs) ? (rawArgs as readonly unknown[]).map((a) => String(a)) : [];
  const cwd = trimmedOrNull(readProp(spec, "cwd"));
  return {
    invocation: Object.freeze({
      grader,
      command,
      args: Object.freeze(args),
      cwd,
      expect_exit_code: expectExit,
    }),
    refusal: null,
  };
}

/** Run the injected executor once, converting every failure mode into UNSCORABLE. */
async function callExecutor(
  grader: GraderKind,
  invocation: GraderInvocation,
  executor: GraderExecutor,
  criterion: string | null,
): Promise<{ exit: number; stdout: string; stderr: string; evidence: string[] } | { refusal: GradeResult }> {
  let raw: ExecutorResult;
  try {
    raw = await executor(invocation);
  } catch (error) {
    return {
      refusal: unscorable(
        grader,
        `the injected executor threw for ${invocation.command}; the grader could not conclude`,
        [`executor error: ${textOf(String(error), 160)}`],
        criterion,
      ),
    };
  }
  if (raw === null || typeof raw !== "object") {
    return {
      refusal: unscorable(
        grader,
        `the injected executor returned ${raw === null ? "null" : typeof raw}, so there is no exit code to read`,
        [],
        criterion,
      ),
    };
  }
  const exit = finiteOrNull(raw.exit_code);
  if (exit === null) {
    return {
      refusal: unscorable(
        grader,
        `the injected executor returned no usable numeric exit_code for ${invocation.command}`,
        [`stdout: ${textOf(raw.stdout, 120)}`, `stderr: ${textOf(raw.stderr, 120)}`],
        criterion,
      ),
    };
  }
  return {
    exit,
    stdout: typeof raw.stdout === "string" ? raw.stdout : textOf(raw.stdout, 400),
    stderr: typeof raw.stderr === "string" ? raw.stderr : textOf(raw.stderr, 400),
    evidence: [
      `command: ${invocation.command}${invocation.args.length > 0 ? ` ${invocation.args.join(" ")}` : ""}`,
      `exit_code: ${exit}`,
      `stdout: ${textOf(raw.stdout, 200)}`,
      `stderr: ${textOf(raw.stderr, 200)}`,
    ],
  };
}

/** `test_result`: the exit code, plus `expect_stdout` when the suite declared one. */
async function gradeTestResult(
  spec: unknown,
  output: unknown,
  executor: GraderExecutor | null,
  criterion: string | null,
): Promise<GradeResult> {
  const declared = readProp(spec, "expect_exit_code");
  const expect = declared === undefined || declared === null ? 0 : finiteOrNull(declared);
  if (expect === null) {
    return unscorable(
      "test_result",
      `test_result declared an \`expect_exit_code\` that is not a finite number (${textOf(declared, 40)}); there is no success condition to compare against`,
      [],
      criterion,
      false,
    );
  }
  const setup = prepareInvocation(spec, "test_result", expect, criterion);
  if (setup.invocation === null) return setup.refusal as GradeResult;
  if (executor === null) {
    return unscorable(
      "test_result",
      `test_result needs a GraderExecutor and none was injected; the command \`${setup.invocation.command}\` did not run`,
      [`command that was not run: ${setup.invocation.command} ${setup.invocation.args.join(" ")}`.trim()],
      criterion,
    );
  }
  const run = await callExecutor("test_result", setup.invocation, executor, criterion);
  if ("refusal" in run) return run.refusal;

  const evidence = [...run.evidence];
  if (output === undefined) evidence.push("no graded output was supplied; a test-result grader does not grade one");
  const exitOk = run.exit === expect;
  if (!exitOk) {
    return fail(
      "test_result",
      0,
      "exit_code",
      `test_result observed exit code ${run.exit}, not the expected ${expect}`,
      evidence,
      criterion,
    );
  }
  const rawStdout = readProp(spec, "expect_stdout");
  if (typeof rawStdout === "string" && rawStdout !== "") {
    let matcher: RegExp;
    try {
      matcher = new RegExp(rawStdout);
    } catch (error) {
      return unscorable(
        "test_result",
        `test_result declared an expect_stdout that did not compile (${textOf(error, 100)}); no output check ran`,
        [...evidence, `expect_stdout that did not compile: ${textOf(rawStdout, 100)}`],
        criterion,
        false,
      );
    }
    const found = matcher.test(run.stdout);
    evidence.push(`expect_stdout: /${textOf(rawStdout, 100)}/ ${found ? "found" : "NOT found"}`);
    return found
      ? pass("test_result", 1, "exit_code", `test_result observed exit ${run.exit} and the expected output pattern`, evidence, criterion)
      : fail("test_result", 0, "exit_code", `test_result observed exit ${run.exit} but the expected output pattern is absent`, evidence, criterion);
  }
  return pass("test_result", 1, "exit_code", `test_result observed exit code ${run.exit}, the expected exit code`, evidence, criterion);
}

/** `compiler_result`: the exit code AND no diagnostic-line match. */
async function gradeCompilerResult(
  spec: unknown,
  output: unknown,
  executor: GraderExecutor | null,
  criterion: string | null,
): Promise<GradeResult> {
  const declared = readProp(spec, "expect_exit_code");
  const expect = declared === undefined || declared === null ? 0 : finiteOrNull(declared);
  if (expect === null) {
    return unscorable(
      "compiler_result",
      `compiler_result declared an \`expect_exit_code\` that is not a finite number (${textOf(declared, 40)}); there is no success condition to compare against`,
      [],
      criterion,
      false,
    );
  }
  const setup = prepareInvocation(spec, "compiler_result", expect, criterion);
  if (setup.invocation === null) return setup.refusal as GradeResult;
  if (executor === null) {
    return unscorable(
      "compiler_result",
      `compiler_result needs a GraderExecutor and none was injected; the command \`${setup.invocation.command}\` did not run`,
      [`command that was not run: ${setup.invocation.command} ${setup.invocation.args.join(" ")}`.trim()],
      criterion,
    );
  }
  const run = await callExecutor("compiler_result", setup.invocation, executor, criterion);
  if ("refusal" in run) return run.refusal;

  const evidence = [...run.evidence];
  if (output === undefined) evidence.push("no graded output was supplied; a compiler-result grader does not grade one");

  const rawPattern = readProp(spec, "diagnostic_pattern");
  // `undefined` -> the default shape. `null` -> explicitly switched off.
  const pattern = rawPattern === null ? null : typeof rawPattern === "string" && rawPattern !== "" ? rawPattern : DEFAULT_COMPILER_DIAGNOSTIC_PATTERN;
  let diagnosticMatched = false;
  if (pattern !== null) {
    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, "mi");
    } catch (error) {
      return unscorable(
        "compiler_result",
        `compiler_result declared a diagnostic_pattern that did not compile (${textOf(error, 100)}); no diagnostic check ran`,
        [...evidence, `diagnostic_pattern that did not compile: ${textOf(pattern, 100)}`],
        criterion,
        false,
      );
    }
    const combined = `${run.stdout}\n${run.stderr}`;
    diagnosticMatched = matcher.test(combined);
    evidence.push(`diagnostic_pattern: ${pattern === DEFAULT_COMPILER_DIAGNOSTIC_PATTERN ? "<default shape>" : pattern}`);
    evidence.push(`diagnostic match: ${diagnosticMatched ? "FOUND" : "none"}`);
  } else {
    evidence.push("diagnostic check: explicitly disabled by diagnostic_pattern: null");
  }

  const exitOk = run.exit === expect;
  if (!exitOk) {
    return fail(
      "compiler_result",
      0,
      "exit_code",
      `compiler_result observed exit code ${run.exit}, not the expected ${expect}`,
      evidence,
      criterion,
    );
  }
  if (diagnosticMatched) {
    return fail(
      "compiler_result",
      0,
      "exit_code",
      `compiler_result observed exit ${run.exit} but an error diagnostic is present in the output`,
      evidence,
      criterion,
    );
  }
  return pass(
    "compiler_result",
    1,
    "exit_code",
    `compiler_result observed exit ${run.exit} and no error diagnostic`,
    evidence,
    criterion,
  );
}

/**
 * `custom_script`: exit code against an EXPLICITLY declared expectation.
 *
 * The missing `expect_exit_code` is UNSCORABLE, and that is the whole point: a
 * script the suite never told what success looks like cannot be graded on exit
 * code 0 without this module inventing a pass condition nobody wrote.
 */
async function gradeCustomScript(
  spec: unknown,
  output: unknown,
  executor: GraderExecutor | null,
  criterion: string | null,
): Promise<GradeResult> {
  const declared = readProp(spec, "expect_exit_code");
  const expect = finiteOrNull(declared);
  if (expect === null) {
    return unscorable(
      "custom_script",
      `custom_script must declare \`expect_exit_code\` and it is ${textOf(declared, 40)}; a script with no declared success condition cannot be graded`,
      [],
      criterion,
      false,
    );
  }
  const setup = prepareInvocation(spec, "custom_script", expect, criterion);
  if (setup.invocation === null) return setup.refusal as GradeResult;
  if (executor === null) {
    return unscorable(
      "custom_script",
      `custom_script needs a GraderExecutor and none was injected; the command \`${setup.invocation.command}\` did not run`,
      [`command that was not run: ${setup.invocation.command} ${setup.invocation.args.join(" ")}`.trim()],
      criterion,
    );
  }
  const run = await callExecutor("custom_script", setup.invocation, executor, criterion);
  if ("refusal" in run) return run.refusal;

  const evidence = [...run.evidence];
  if (output === undefined) evidence.push("no graded output was supplied; a custom-script grader does not grade one");
  if (run.exit !== expect) {
    return fail(
      "custom_script",
      0,
      "exit_code",
      `custom_script observed exit code ${run.exit}, not the declared ${expect}`,
      evidence,
      criterion,
    );
  }
  const rawStdout = readProp(spec, "expect_stdout");
  if (typeof rawStdout === "string" && rawStdout !== "") {
    let matcher: RegExp;
    try {
      matcher = new RegExp(rawStdout);
    } catch (error) {
      return unscorable(
        "custom_script",
        `custom_script declared an expect_stdout that did not compile (${textOf(error, 100)}); no output check ran`,
        [...evidence, `expect_stdout that did not compile: ${textOf(rawStdout, 100)}`],
        criterion,
        false,
      );
    }
    const found = matcher.test(run.stdout);
    evidence.push(`expect_stdout: /${textOf(rawStdout, 100)}/ ${found ? "found" : "NOT found"}`);
    return found
      ? pass("custom_script", 1, "exit_code", `custom_script observed the declared exit code and the declared output pattern`, evidence, criterion)
      : fail("custom_script", 0, "exit_code", `custom_script observed the declared exit code but the declared output pattern is absent`, evidence, criterion);
  }
  return pass("custom_script", 1, "exit_code", `custom_script observed the declared exit code ${run.exit}`, evidence, criterion);
}

/* ========================================================================== */
/* llm_judge                                                                   */
/* ========================================================================== */

/**
 * §20 `LLM judge`, against an INJECTED adapter only.
 *
 * Every route below ends at UNSCORABLE, never at PASS and never at a made-up score:
 *   - no adapter injected          (the DEFAULT on this host)
 *   - the adapter threw
 *   - the adapter returned a non-object
 *   - the reply has neither a usable score nor a boolean `passed`
 *   - the score is not finite, or falls outside the declared range (REFUSED, not clamped)
 */
async function gradeLlmJudge(spec: unknown, output: unknown, judge: JudgeAdapter | null, criterion: string | null): Promise<GradeResult> {
  const ownCriterion = trimmedOrNull(readProp(spec, "criterion")) ?? criterion;
  const text = gradedText(output);
  if (text === null) {
    return unscorable(
      "llm_judge",
      `llm_judge needs the graded output as a string and ${output === undefined ? "none was supplied" : `a ${typeof output} was supplied`}; there is nothing to judge`,
      [],
      ownCriterion,
    );
  }
  const min = finiteOrNull(readProp(spec, "score_min")) ?? 0;
  const max = finiteOrNull(readProp(spec, "score_max")) ?? 1;
  if (!(min <= max)) {
    return unscorable(
      "llm_judge",
      `llm_judge declares score_min ${min} above score_max ${max}; the judge has no coherent scale to answer on`,
      [],
      ownCriterion,
      false,
    );
  }
  if (judge === null) {
    return unscorable(
      "llm_judge",
      "llm_judge needs an injected JudgeAdapter and none was supplied. NO JUDGE WAS CONTACTED and no score exists: this build has no HTTP client, no provider SDK and no credential, so any number here would be fabricated.",
      [`output withheld from grading: ${textOf(text, 120)}`],
      ownCriterion,
    );
  }

  const request: JudgeRequest = Object.freeze({
    grader: "llm_judge",
    output: text,
    criterion: ownCriterion ?? "the suite declared no criterion",
    expected: trimmedOrNull(readProp(spec, "expected")),
    score_min: min,
    score_max: max,
  });

  let raw: JudgeReply;
  try {
    raw = await judge(request);
  } catch (error) {
    return unscorable(
      "llm_judge",
      `the injected judge threw; the grade could not conclude (${textOf(String(error), 120)})`,
      [`judge error: ${textOf(String(error), 160)}`],
      ownCriterion,
    );
  }
  if (raw === null || typeof raw !== "object") {
    return unscorable(
      "llm_judge",
      `the injected judge returned ${raw === null ? "null" : typeof raw}, not a verdict`,
      [],
      ownCriterion,
    );
  }

  const evidence = [
    `judge criterion: ${request.criterion}`,
    `score range: [${min}, ${max}]`,
    `output length: ${Array.from(text).length} code points`,
  ];
  const reason = trimmedOrNull(raw.reason);
  if (reason !== null) evidence.push(`judge reason: ${textOf(reason, 160)}`);

  const score = finiteOrNull(raw.score);
  if (score !== null) {
    if (score < min || score > max) {
      return unscorable(
        "llm_judge",
        `the injected judge returned score ${score}, outside the declared range [${min}, ${max}]; the value was REFUSED rather than clamped`,
        [...evidence, `refused score: ${score}`],
        ownCriterion,
      );
    }
    evidence.push(`judge score: ${score}`);
    return score >= max
      ? pass("llm_judge", score, "judge_score", `the injected judge scored ${score}, at the top of the declared range`, evidence, ownCriterion)
      : score <= min
        ? fail("llm_judge", score, "judge_score", `the injected judge scored ${score}, at the bottom of the declared range`, evidence, ownCriterion)
        : score * 2 - 1 > 0
          ? pass("llm_judge", score, "judge_score", `the injected judge scored ${score} above the midpoint of [${min}, ${max}]`, evidence, ownCriterion)
          : fail("llm_judge", score, "judge_score", `the injected judge scored ${score} at or below the midpoint of [${min}, ${max}]`, evidence, ownCriterion);
  }

  if (typeof raw.passed === "boolean") {
    evidence.push(`judge returned a boolean \`passed\`, not a graded score; the score below is that boolean restated`);
    return raw.passed
      ? pass("llm_judge", 1, "judge_passed_boolean", "the injected judge returned passed=true", evidence, ownCriterion)
      : fail("llm_judge", 0, "judge_passed_boolean", "the injected judge returned passed=false", evidence, ownCriterion);
  }

  return unscorable(
    "llm_judge",
    "the injected judge returned neither a finite score nor a boolean `passed`; there is nothing to grade and no score may be invented",
    evidence,
    ownCriterion,
  );
}

/* ========================================================================== */
/* grade()                                                                     */
/* ========================================================================== */

/**
 * §20 grade one task. TOTAL: this function never throws and its promise never
 * rejects, for ANY input including `null`, a number, an object with throwing
 * getters, or a spec whose kind is not one of the seven.
 *
 * The only way out of the dispatch switch is a return, and every failure mode
 * inside is a `return`, so the trailing `catch` exists purely as a floor for a
 * defect in this file rather than as an expected path.
 */
export async function grade(spec: GraderSpec | null | undefined, deps: GradeDeps = {}): Promise<GradeResult> {
  try {
    const kind = readProp(spec, "kind");
    if (!isGraderKind(kind)) {
      return unscorable(
        "unrecognized",
        `grader kind ${textOf(kind, 60)} is not one of the seven §20 kinds (${GRADER_KINDS.join("|")}); nothing was graded`,
        [],
        criterionOf(spec),
        false,
      );
    }
    const criterion = criterionOf(spec);
    const executor = typeof deps?.executor === "function" ? deps.executor : null;
    const judge = typeof deps?.judge === "function" ? deps.judge : null;
    const output = deps?.output;

    switch (kind) {
      case "exact_match":
        return gradeExactMatch(spec, output, criterion);
      case "regex":
        return gradeRegex(spec, output, criterion);
      case "json_schema":
        return gradeJsonSchema(spec, output, criterion);
      case "test_result":
        return gradeTestResult(spec, output, executor, criterion);
      case "compiler_result":
        return gradeCompilerResult(spec, output, executor, criterion);
      case "custom_script":
        return gradeCustomScript(spec, output, executor, criterion);
      case "llm_judge":
        return gradeLlmJudge(spec, output, judge, criterion);
      default:
        // Unreachable while `kind` is narrowed by `isGraderKind`; kept so a future
        // eighth member of the list cannot fall through without a verdict.
        return unscorable("unrecognized", `grader kind ${kind} has no implementation; nothing was graded`, [], criterion, false);
    }
  } catch (error) {
    // The floor. A validator must never be the thing that breaks a caller's normal
    // path (§23); if this ever fires it is a defect in this file, and the reason
    // says so rather than pretending the grade was merely unmeasurable.
    return unscorable(
      "unrecognized",
      `grade() hit an unexpected internal failure (${textOf(error, 160)}); no verdict was reached`,
      [`internal error: ${textOf(String(error), 200)}`],
      null,
      false,
    );
  }
}

/**
 * A one-line summary suitable for `eval_results.detail`.
 *
 * Pure and total: any input produces a bounded string. Used by `harness.ts` and
 * exported so a caller writing its own store produces the same detail text.
 */
export function gradeDetail(result: GradeResult | null | undefined): string {
  if (result === null || result === undefined || typeof result !== "object") return "no grade result";
  const verdict = isGradeVerdict(result.verdict) ? result.verdict : "UNSCORABLE";
  const score = finiteOrNull(result.score);
  const source = typeof result.score_source === "string" ? result.score_source : "none";
  const head = `${verdict} score=${score === null ? "UNAVAILABLE" : String(score)} source=${source}`;
  const reason = typeof result.reason === "string" ? result.reason : "";
  return reason === "" ? head : `${head} — ${textOf(reason, 400)}`;
}
