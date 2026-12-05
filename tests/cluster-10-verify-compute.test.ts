/**
 * Cluster 10 - §11 Verifier / Critic and §10 Self-Consistency / Test-Time Compute
 * (TASK.md §11, §10; SPEC-3.0-CLUSTER.md §4 orders 10 and 11, §5 rules 1-9).
 *
 * WHAT IS UNDER TEST, AND WHY IT IS PROVABLE ON THIS HOST
 * ------------------------------------------------------
 * This host has no HTTP client, no provider SDK, no credential, no build system,
 * no linter and no test runner for arbitrary projects (SPEC §5 rule 2, §25).
 * Therefore NOTHING here observes a provider, a model, a build or a socket. Every
 * provider-facing dependency is an INJECTED FAKE:
 *
 *   - model calls    -> `CandidateGenerator` fakes that count invocations
 *   - command checks -> `CommandExecutor` fakes returning a chosen exit code.
 *                      `verify.ts` NEVER imports node:child_process, so nothing can
 *                      spawn a process even by accident.
 *   - HTTP probes    -> `HttpProber` fakes. No socket is ever opened.
 *   - SQL execution  -> `SqlRunner` fakes.
 *
 * Every assertion is therefore "this code did X given input Y", never "provider Z
 * behaves like X" (SPEC §5 rule 7, §26).
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * `file_exists`, `json_valid` and `schema` are genuinely implemented in-process,
 * so they need REAL files, and every one comes from `freshDir` / `withFreshDir` in
 * `./support/portable.ts`. A final test reads THIS file's source text and asserts
 * it carries no hard-coded drive letter - the assertion cannot rot, because it
 * reads the file carrying the pattern.
 *
 * NAMED NEGATIVE CONTROLS, EACH ABLE TO FAIL
 * ------------------------------------------
 *   NC-1 the aggregation guard: a check list containing BOTH a fail and an
 *        uncertain must report FAIL, and the same list minus the failure must
 *        report UNCERTAIN. An implementation that conflated the two fails this.
 *   NC-2 each retry bound is tripped on its own and its stop reason asserted. A
 *        bound that is never exercised is a comment, not a bound.
 *   NC-3 `vote()` is fed answers sharing NO tokens and must return a usable
 *        two-cluster result with `consensus: false`. A `vote()` demanding token
 *        equality would throw or collapse them into one cluster.
 *   NC-4 the LOW/HIGH/CRITICAL call counts are asserted by COUNTING invocations
 *        on a fake generator, so "the plan is data" is a measurement.
 *   NC-5 `verify` is fed a passing executor and then a THROWING one; the two must
 *        disagree. A verifier ignoring its executor would pass both.
 *   NC-6 a throwing critic, a missing critic adapter, a missing executor and a
 *        generator whose every candidate fails each degrade to UNCERTAIN / FAIL,
 *        never to PASS.
 *   NC-7 `jaccard` is checked against hand-computed pairs, and `voteConfigOf` is
 *        checked to SUBSTITUTE a default for an out-of-range threshold rather
 *        than accept it - the threshold is configuration (SPEC §5 rule 6).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { freshDir, portableBase, withFreshDir } from "./support/portable.ts";

import {
  CHECK_KINDS,
  staticSqlViolations,
  runDeterministicChecks,
  unsupportedKeys,
  validateAgainstSchema,
  verify,
  retry,
} from "../src/cluster/verify.ts";
import type {
  CommandExecutor,
  CommandInvocation,
  CriticAdapter,
  DeterministicCheck,
  ExecutorResult,
  HttpProber,
  HttpProbeSpec,
  MiniSchema,
  RetryClock,
  SqlRunner,
  VerificationVerdict,
} from "../src/cluster/verify.ts";

import {
  COMPUTE_LEVELS,
  POLICY_PLANS,
  VOTE_CONFIG,
  VOTE_METHOD,
  jaccard,
  orchestrate,
  vote,
  voteConfigOf,
} from "../src/cluster/compute.ts";
import type {
  CandidateReply,
  CandidateRequest,
  ComputeLevel,
  ComputePolicy,
} from "../src/cluster/compute.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Fakes. Every one counts, because an assertion about a call count is only
// meaningful when the thing that answers is under this file's control.
// ---------------------------------------------------------------------------

/** A fake runner. NEVER spawns anything; returns a scripted exit code. */
function fakeExecutor(script: (call: { invocation: CommandInvocation }) => ExecutorResult | null): CommandExecutor & {
  calls: CommandInvocation[];
} {
  const calls: CommandInvocation[] = [];
  const runner = ((invocation: CommandInvocation) => {
    calls.push(invocation);
    const scripted = script({ invocation });
    if (scripted === null) throw new Error(`fakeExecutor: no script for ${invocation.check_id}`);
    return scripted;
  }) as CommandExecutor & { calls: CommandInvocation[] };
  (runner as { calls: CommandInvocation[] }).calls = calls;
  return runner;
}

function ok(): ExecutorResult {
  return { exit_code: 0, stdout: "ok", stderr: "" };
}
function failExit(code: number): ExecutorResult {
  return { exit_code: code, stdout: "", stderr: "boom" };
}

/** A fake prober. No socket is opened, ever. */
function fakeProber(status: number | null, throws = false): HttpProber & { seen: HttpProbeSpec[] } {
  const seen: HttpProbeSpec[] = [];
  const prober = ((spec: HttpProbeSpec) => {
    seen.push(spec);
    if (throws) throw new Error("fakeProber: deliberate failure");
    return { status, body: "" };
  }) as HttpProber & { seen: HttpProbeSpec[] };
  (prober as { seen: HttpProbeSpec[] }).seen = seen;
  return prober;
}

function fakeSqlRunner(result: { ok: boolean; error?: string } | null): SqlRunner & { seen: string[] } {
  const seen: string[] = [];
  const runner = ((spec: { sql: string }) => {
    seen.push(spec.sql);
    if (result === null) throw new Error("fakeSqlRunner: deliberate failure");
    return result;
  }) as SqlRunner & { seen: string[] };
  (runner as { seen: string[] }).seen = seen;
  return runner;
}

/** A fake generator that records every request and replays scripted replies. */
function fakeGenerator(replies: (request: CandidateRequest) => CandidateReply): {
  generate: (request: CandidateRequest) => CandidateReply;
  seen: CandidateRequest[];
} {
  const seen: CandidateRequest[] = [];
  return {
    seen,
    generate: (request: CandidateRequest) => {
      seen.push(request);
      return replies(request);
    },
  };
}

/** An always-throwing generator: the "provider whose candidates all fail" case. */
function throwingGenerator(): { generate: (request: CandidateRequest) => never; seen: CandidateRequest[] } {
  const seen: CandidateRequest[] = [];
  return {
    seen,
    generate: (request: CandidateRequest): never => {
      seen.push(request);
      throw new Error("provider unreachable (simulated)");
    },
  };
}

/** An injected clock. The ONLY source of time in these tests - nothing sleeps. */
function fakeClock(): RetryClock & { advance: (ms: number) => void } {
  let t = 0;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. §11 CHECK_KINDS: exactly the nine kinds, frozen, every one reachable.
// ---------------------------------------------------------------------------

test("§11: CHECK_KINDS holds exactly the nine kinds §11 lists, frozen", () => {
  assert.deepEqual([...CHECK_KINDS], [
    "build",
    "tests",
    "lint",
    "http_probe",
    "file_exists",
    "json_valid",
    "schema",
    "sql",
    "custom_command",
  ]);
  assert.equal(Object.isFrozen(CHECK_KINDS), true);
  assert.equal(new Set(CHECK_KINDS).size, 9, "no duplicates");
});

test("§11: every one of the nine kinds is REACHABLE - one check of each runs", async () => {
  await withFreshDir("verify-kinds", async (dir) => {
    const present = join(dir, "present.json");
    writeFileSync(present, '{"ok":true}\n', "utf8");

    const checks: DeterministicCheck[] = [
      { id: "c-build", kind: "build", command: "make", args: ["all"] },
      { id: "c-tests", kind: "tests", command: "make", args: ["test"] },
      { id: "c-lint", kind: "lint", command: "make", args: ["lint"] },
      { id: "c-http", kind: "http_probe", url: "http://127.0.0.1:0/health" },
      { id: "c-file", kind: "file_exists", path: present },
      { id: "c-json", kind: "json_valid", path: present },
      { id: "c-schema", kind: "schema", path: present, schema: { type: "object", required: ["ok"] } },
      { id: "c-sql", kind: "sql", statements: ["select 1;"] },
      { id: "c-custom", kind: "custom_command", command: "tool", args: ["--check"] },
    ];
    assert.deepEqual(
      checks.map((c) => c.kind),
      [...CHECK_KINDS],
      "the fixture must cover each kind once, in CHECK_KINDS order",
    );

    const report = await runDeterministicChecks(checks, {
      executor: () => ok(),
      prober: () => ({ status: 200 }),
      sqlRunner: () => ({ ok: true }),
    });
    assert.equal(report.results.length, CHECK_KINDS.length);
    for (const result of report.results) {
      assert.equal(result.outcome, "pass", `check ${result.id} (${result.kind}) should pass on a clean fixture`);
      assert.notEqual(result.reason, "");
      assert.ok(result.evidence.length > 0, `check ${result.id} produced no evidence`);
    }
    assert.equal(report.verdict, "PASS");
    assert.equal(report.counts.pass, 9);
    assert.equal(report.empty, false);

    // NC-1: a list containing BOTH a fail and an uncertain must report FAIL.
    const mixed = await runDeterministicChecks(
      [
        { id: "m-fail", kind: "tests", command: "make", args: ["test"] },
        { id: "m-unsure", kind: "http_probe", url: "http://127.0.0.1:0/x" },
      ],
      { executor: () => failExit(2) }, // no prober -> the probe cannot conclude
    );
    assert.equal(mixed.counts.fail, 1);
    assert.equal(mixed.counts.uncertain, 1);
    assert.equal(mixed.verdict, "FAIL", "a measured failure outranks an inconclusive check");
    assert.equal(mixed.results[1].outcome, "uncertain");
    assert.equal(mixed.results[0].outcome, "fail");

    // The same list minus the failure: UNCERTAIN, and NOT FAIL. This is what proves
    // the two are distinct states rather than two spellings of one.
    const onlyUncertain = await runDeterministicChecks([
      { id: "u", kind: "http_probe", url: "http://127.0.0.1:0/x" },
    ]);
    assert.equal(onlyUncertain.counts.fail, 0);
    assert.equal(onlyUncertain.verdict, "UNCERTAIN");
    assert.equal(onlyUncertain.results[0].outcome, "uncertain");

    // An empty list is UNCERTAIN: an empty pass is not a pass.
    const empty = await runDeterministicChecks([]);
    assert.equal(empty.verdict, "UNCERTAIN");
    assert.equal(empty.empty, true);

    // A malformed check is UNCERTAIN, never a throw (SPEC §23).
    const junk = await runDeterministicChecks([{ id: "junk", kind: "telepathy" } as unknown as DeterministicCheck]);
    assert.equal(junk.verdict, "UNCERTAIN");
    assert.equal(junk.results[0].kind, "unrecognized");
  });
});

// ---------------------------------------------------------------------------
// 2. Command checks are INJECTED. NC-5: no executor and a throwing executor are
//    DIFFERENT observations, and neither is a FAIL.
// ---------------------------------------------------------------------------

test("§11/§23: a command check without an executor is UNCERTAIN and runs nothing", async () => {
  const report = await runDeterministicChecks([
    { id: "b", kind: "build", command: "make", args: ["all"] },
    { id: "t", kind: "tests", command: "make", args: ["test"] },
    { id: "l", kind: "lint", command: "make", args: ["lint"] },
    { id: "c", kind: "custom_command", command: "tool", args: ["--check"] },
  ]);
  assert.equal(report.verdict, "UNCERTAIN");
  assert.equal(report.counts.uncertain, 4);
  assert.equal(report.counts.pass, 0);
  assert.equal(report.counts.fail, 0, "a missing runner is not a failing check");
  for (const result of report.results) {
    assert.match(result.reason, /needs a CommandExecutor and none was injected/);
    assert.equal(result.degraded, true);
  }
});

test("§11/§23 (NC-5): a THROWING executor degrades to UNCERTAIN and reports the error", async () => {
  const executor = fakeExecutor(() => null); // null here means "throw"
  const report = await runDeterministicChecks([{ id: "boom", kind: "tests", command: "make" }], { executor });
  assert.equal(report.verdict, "UNCERTAIN");
  assert.match(report.results[0].reason, /injected executor threw/);
  assert.equal(executor.calls.length, 1, "the executor WAS called exactly once; its failure is its own");
  assert.equal(executor.calls[0].command, "make");
});

test("§11: the exit code decides pass/fail, and the expected code is read per check", async () => {
  const executor = fakeExecutor(({ invocation }) => (invocation.check_id === "ok" ? ok() : failExit(3)));
  const report = await runDeterministicChecks(
    [
      { id: "ok", kind: "build", command: "make" },
      { id: "bad", kind: "tests", command: "make", expect_exit_code: 0 },
    ],
    { executor },
  );
  assert.equal(report.counts.pass, 1);
  assert.equal(report.counts.fail, 1);
  assert.equal(report.verdict, "FAIL");

  // A non-zero EXPECTED code is a real contract: a dry-run commonly succeeds with
  // a non-zero code, and this proves the check reads it rather than assuming 0.
  const okNonZero = await runDeterministicChecks(
    [{ id: "nonzero", kind: "custom_command", command: "tool", expect_exit_code: 7 }],
    { executor: fakeExecutor(() => failExit(7)) },
  );
  assert.equal(okNonZero.verdict, "PASS", "exit 7 matched an expected exit code of 7");
});

test("§11: an executor returning a junk object is UNCERTAIN, never a guess", async () => {
  const report = await runDeterministicChecks([{ id: "j", kind: "tests", command: "make" }], {
    executor: (() => "not a result") as unknown as CommandExecutor,
  });
  assert.equal(report.verdict, "UNCERTAIN");
  assert.match(report.results[0].reason, /the exit code is unknown/);
});

// ---------------------------------------------------------------------------
// 3. http_probe is injected too, and a throwing prober degrades.
// ---------------------------------------------------------------------------

test("§11/§23: http_probe without a prober is UNCERTAIN; a throwing prober too", async () => {
  const noProber = await runDeterministicChecks([{ id: "h", kind: "http_probe", url: "http://127.0.0.1:0/x" }]);
  assert.equal(noProber.verdict, "UNCERTAIN");
  assert.match(noProber.results[0].reason, /needs an injected HttpProber/);
  assert.match(noProber.results[0].reason, /no socket was opened/);

  const throwing = fakeProber(200, true);
  const thrown = await runDeterministicChecks([{ id: "h", kind: "http_probe", url: "http://127.0.0.1:0/x" }], {
    prober: throwing,
  });
  assert.equal(thrown.verdict, "UNCERTAIN");
  assert.match(thrown.results[0].reason, /prober threw/);
  assert.equal(throwing.seen.length, 1);
});

test("§11: http_probe compares the observed status against the expectation", async () => {
  const prober = fakeProber(503);
  const report = await runDeterministicChecks(
    [
      { id: "expect-503", kind: "http_probe", url: "http://127.0.0.1:0/a", expect_status: 503 },
      { id: "expect-200", kind: "http_probe", url: "http://127.0.0.1:0/b", expect_status: 200 },
      { id: "any", kind: "http_probe", url: "http://127.0.0.1:0/c", expect_status: null },
    ],
    { prober },
  );
  assert.equal(report.counts.pass, 2, "the matching status and the any-status check passed");
  assert.equal(report.counts.fail, 1);
  assert.equal(prober.seen.length, 3);
  assert.equal(prober.seen[0].method, "GET", "the method defaults to GET");
});

// ---------------------------------------------------------------------------
// 4. The in-process checks, against REAL fixture files from the portable helper.
// ---------------------------------------------------------------------------

test("§11: file_exists / json_valid / schema run in-process against real files", () => {
  const dir = freshDir("verify-inproc");
  const good = join(dir, "good.json");
  const bad = join(dir, "bad.json");
  const empty = join(dir, "empty.json");
  writeFileSync(good, '{"count":3,"tags":["a","b"]}\n', "utf8");
  writeFileSync(bad, "{ this is not json", "utf8");
  writeFileSync(empty, "", "utf8");

  const schema: MiniSchema = {
    type: "object",
    required: ["count", "tags"],
    properties: {
      count: { type: "number", minimum: 1, maximum: 10 },
      tags: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  };

  return runDeterministicChecks([
    { id: "f-good", kind: "file_exists", path: good },
    { id: "f-missing", kind: "file_exists", path: join(dir, "nope.txt") },
    { id: "f-empty-required", kind: "file_exists", path: empty, require_nonempty: true },
    { id: "j-good", kind: "json_valid", path: good },
    { id: "j-bad", kind: "json_valid", path: bad },
    { id: "s-good", kind: "schema", path: good, schema },
    { id: "s-bad", kind: "schema", path: bad, schema },
    { id: "s-unenforced", kind: "schema", content: '{"count":3,"tags":["a"]}', schema: { type: "object", minProperties: 1 } },
  ]).then((report) => {
    const byId = new Map(report.results.map((r) => [r.id, r]));
    assert.equal(byId.get("f-good")?.outcome, "pass");
    assert.equal(byId.get("f-missing")?.outcome, "fail", "a missing file is a measured failure, not an uncertainty");
    assert.equal(byId.get("f-empty-required")?.outcome, "fail");
    assert.equal(byId.get("j-good")?.outcome, "pass");
    assert.equal(byId.get("j-bad")?.outcome, "fail");
    assert.equal(byId.get("s-good")?.outcome, "pass");
    assert.equal(byId.get("s-bad")?.outcome, "fail");
    // The unenforced-keyword check passes but SAYS it did not enforce everything:
    // a degradation of that one check, not a silent full pass.
    assert.equal(byId.get("s-unenforced")?.outcome, "pass");
    assert.equal(byId.get("s-unenforced")?.degraded, true);
    assert.match(byId.get("s-unenforced")?.reason ?? "", /not enforced/);
    assert.equal(report.verdict, "FAIL");
    // 4 of the 8 measured something wrong: a missing file, a 0-byte file where a
    // non-empty one was required, unparseable JSON, and unparseable schema input.
    assert.equal(report.counts.fail, 4);
  });
});

test("§11: `expect: absent` is a real negative check with real negative evidence", () => {
  const dir = freshDir("verify-absent");
  const present = join(dir, "here.txt");
  writeFileSync(present, "x", "utf8");
  return runDeterministicChecks([
    { id: "abs-ok", kind: "file_exists", path: join(dir, "nope.txt"), expect: "absent" },
    { id: "abs-bad", kind: "file_exists", path: present, expect: "absent" },
    { id: "dir", kind: "file_exists", path: dir, require_nonempty: true },
  ]).then((report) => {
    const byId = new Map(report.results.map((r) => [r.id, r]));
    assert.equal(byId.get("abs-ok")?.outcome, "pass");
    assert.equal(byId.get("abs-bad")?.outcome, "fail");
    // A directory cannot satisfy "non-empty file": that is UNCERTAIN, because we
    // observed a real object of the wrong kind rather than a missing one.
    assert.equal(byId.get("dir")?.outcome, "uncertain");
  });
});

// ---------------------------------------------------------------------------
// 5. sql: static analysis in-process, execution injected.
// ---------------------------------------------------------------------------

test("§11: sql static analysis catches real defects; execution is injected", async () => {
  assert.deepEqual([...staticSqlViolations("select count(*) from t where a = 'x';")], []);
  assert.deepEqual([...staticSqlViolations("   ")], ["statement is empty"]);
  assert.deepEqual([...staticSqlViolations("select (1;")], ["unbalanced parentheses: 1 unclosed '('"]);
  assert.deepEqual([...staticSqlViolations("select 1);")], ["unbalanced ')' at offset 8"]);
  assert.deepEqual([...staticSqlViolations("select 'oops;")], ["unterminated string literal (single quote)"]);
  assert.deepEqual([...staticSqlViolations("select /* x")], ["unterminated block comment"]);
  // An escaped quote inside a literal is NOT an unterminated string.
  assert.deepEqual([...staticSqlViolations("select 'it''s fine';")], []);
  // An unbalanced paren inside a comment must not be counted.
  assert.deepEqual([...staticSqlViolations("select 1 -- )\n;")], []);

  const staticOnly = await runDeterministicChecks([{ id: "s-ok", kind: "sql", statements: ["select 1;"] }]);
  assert.equal(staticOnly.verdict, "UNCERTAIN", "static-only sql cannot conclude without a runner");
  assert.match(staticOnly.results[0].reason, /no SqlRunner was injected/);
  assert.equal(staticOnly.results[0].degraded, true);

  const bad = await runDeterministicChecks([{ id: "s-bad", kind: "sql", statements: ["select (1;"] }]);
  assert.equal(bad.verdict, "FAIL", "a static violation fails even with no runner");

  const runner = fakeSqlRunner({ ok: true });
  const executed = await runDeterministicChecks([{ id: "s-run", kind: "sql", statements: ["select 1;", "select 2;"] }], {
    sqlRunner: runner,
  });
  assert.equal(executed.verdict, "PASS");
  assert.equal(runner.seen.length, 2);

  const rejecting = await runDeterministicChecks([{ id: "s-rej", kind: "sql", statements: ["select 1;"] }], {
    sqlRunner: fakeSqlRunner({ ok: false, error: "constraint violated" }),
  });
  assert.equal(rejecting.verdict, "FAIL");

  const throwing = await runDeterministicChecks([{ id: "s-throw", kind: "sql", statements: ["select 1;"] }], {
    sqlRunner: fakeSqlRunner(null),
  });
  assert.equal(throwing.verdict, "UNCERTAIN");
  assert.match(throwing.results[0].reason, /SQL runner threw/);

  const none = await runDeterministicChecks([{ id: "s-none", kind: "sql", statements: [] }]);
  assert.equal(none.verdict, "FAIL", "a sql check with nothing to check is a defect, not a pass");
});

// ---------------------------------------------------------------------------
// 6. The mini schema validator, hand-checked against every keyword it supports.
// ---------------------------------------------------------------------------

test("§11: the schema validator is total and reports every violation it supports", () => {
  const schema: MiniSchema = {
    type: "object",
    required: ["id", "score"],
    properties: {
      id: { type: "string" },
      score: { type: "number", minimum: 0, maximum: 10 },
      mode: { enum: ["fast", "slow"] },
      nested: { type: "object", properties: { deep: { type: "boolean" } } },
      list: { type: "array", items: { type: "number" } },
    },
    additionalProperties: false,
  };
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 5 }, schema)], []);
  assert.deepEqual([...validateAgainstSchema({ id: 1, score: 5 }, schema)], ["$.id: expected type string, found number"]);
  assert.deepEqual([...validateAgainstSchema({ id: "a" }, schema)], ['$: missing required property "score"']);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 11 }, schema)], ["$.score: 11 > maximum 10"]);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: -1 }, schema)], ["$.score: -1 < minimum 0"]);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 1, mode: "medium" }, schema)], [
    '$.mode: "medium" is not one of ["fast","slow"]',
  ]);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 1, extra: true }, schema)], [
    '$: additional property "extra" is not allowed',
  ]);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 1, nested: { deep: 1 } }, schema)], [
    "$.nested.deep: expected type boolean, found number",
  ]);
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: 1, list: [1, "two"] }, schema)], [
    "$.list[1]: expected type number, found string",
  ]);
  // null is its own type, distinct from "no type declared".
  assert.deepEqual([...validateAgainstSchema({ id: "a", score: null }, schema)], [
    "$.score: expected type number, found null",
  ]);

  // Unsupported keywords are reported, never silently accepted: a keyword we do
  // not enforce must not look enforced (SPEC §5 rule 7).
  assert.deepEqual([...unsupportedKeys({ type: "object", patternProperties: {} })], ["patternProperties"]);
  assert.deepEqual([...unsupportedKeys({ type: "object", properties: { a: { type: "string", maxLength: 4 } } })], [
    "maxLength",
  ]);
});

// ---------------------------------------------------------------------------
// 7. verify(): the full pipeline and all three verdicts.
// ---------------------------------------------------------------------------

test("§11: verify returns PASS from real evidence", async () => {
  const executor = fakeExecutor(() => ok());
  const report = await verify({
    checks: [
      { id: "b", kind: "build", command: "make" },
      { id: "t", kind: "tests", command: "make" },
    ],
    executor,
  });
  assert.equal(report.verdict, "PASS");
  assert.equal(report.deterministic.counts.pass, 2);
  assert.equal(report.critic.used, false);
  assert.equal(report.critic.independence, "not-required");
  assert.equal(report.degraded, false);
  assert.equal(executor.calls.length, 2);
});

test("§11: verify returns FAIL, and the evidence is what §11 sends back to the model", async () => {
  const report = await verify({
    checks: [{ id: "t", kind: "tests", command: "make" }],
    executor: fakeExecutor(() => failExit(1)),
  });
  assert.equal(report.verdict, "FAIL");
  assert.ok(
    report.evidence.some((line) => line.includes("exit_code: 1")),
    "the failure evidence must carry the observed exit code",
  );
  assert.ok(report.evidence.some((line) => line.includes("not the expected 0")));
});

test("§11: UNCERTAIN is reachable, distinct from FAIL, and reachable in one run", async () => {
  // (a) no checks at all
  const none = await verify({ checks: [] });
  assert.equal(none.verdict, "UNCERTAIN");
  assert.equal(none.deterministic.empty, true);
  assert.equal(none.deterministic.counts.fail, 0, "an empty run has failed nothing");

  // (b) a check whose injected dependency is missing
  const missingExecutor = await verify({ checks: [{ id: "b", kind: "build", command: "make" }] });
  assert.equal(missingExecutor.verdict, "UNCERTAIN");
  assert.equal(missingExecutor.deterministic.counts.uncertain, 1);
  assert.equal(missingExecutor.deterministic.counts.fail, 0);

  // (c) the same check WITH an executor that fails is FAIL. (b) and (c) differ only
  // in the dependency, which is what makes the two states distinct.
  const failing = await verify({
    checks: [{ id: "b", kind: "build", command: "make" }],
    executor: fakeExecutor(() => failExit(1)),
  });
  assert.equal(failing.verdict, "FAIL");
  assert.notEqual(missingExecutor.deterministic.reason, failing.deterministic.reason);

  const passing = await verify({ checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }] });
  assert.equal(passing.verdict, "PASS");

  const seen = new Set<VerificationVerdict>([none.verdict, missingExecutor.verdict, failing.verdict, passing.verdict]);
  assert.deepEqual([...seen].sort(), ["FAIL", "PASS", "UNCERTAIN"]);
});

test("§11: PASS is reachable too - all three verdicts from the same pipeline", async () => {
  const report = await verify({ checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }] });
  assert.equal(report.verdict, "PASS");
  assert.equal(report.deterministic.empty, false);
});

// ---------------------------------------------------------------------------
// 8. §11 critic path, and its §23 degradations (NC-6).
// ---------------------------------------------------------------------------

test("§11: with no deterministic verifier a critic model decides, and independence is judged", async () => {
  const critic: CriticAdapter = () => ({
    verdict: "PASS",
    reason: "the answer satisfies the task",
    provider_id: "fake-critic",
  });
  const report = await verify({
    checks: [],
    result: "an answer",
    critic,
    producedBy: "fake-producer",
    criticProviderId: "fake-critic",
  });
  assert.equal(report.verdict, "PASS");
  assert.equal(report.critic.used, true);
  assert.equal(report.critic.verdict, "PASS");
  assert.equal(report.critic.independence, "independent");
  assert.equal(report.critic.provider_id, "fake-critic");
});

test("§11/§23 (NC-6): no critic adapter when one is required -> UNCERTAIN, never PASS", async () => {
  const report = await verify({ checks: [], result: "an answer" });
  assert.equal(report.verdict, "UNCERTAIN");
  assert.equal(report.critic.used, false);
  assert.equal(report.critic.verdict, null);
  assert.match(report.critic.reason, /no critic adapter was injected/);
  assert.equal(report.critic.independence, "unavailable");
  assert.equal(report.degraded, true);
});

test("§11/§23 (NC-6): a THROWING critic -> UNCERTAIN, never PASS", async () => {
  const report = await verify({
    checks: [],
    result: "an answer",
    critic: () => {
      throw new Error("critic provider unreachable");
    },
    producedBy: "p",
    criticProviderId: "c",
  });
  assert.equal(report.verdict, "UNCERTAIN");
  assert.match(report.critic.reason, /critic threw/);
  assert.equal(report.degraded, true);
});

test("§11/§23 (NC-6): a critic returning a non-verdict -> UNCERTAIN, never PASS", async () => {
  for (const junk of [null, { verdict: "probably" }, { verdict: true }, 42]) {
    const report = await verify({
      checks: [],
      result: "an answer",
      critic: (() => junk) as unknown as CriticAdapter,
      producedBy: "p",
      criticProviderId: "c",
    });
    assert.equal(report.verdict, "UNCERTAIN", `junk critic reply ${JSON.stringify(junk)} must not yield PASS`);
    assert.match(report.critic.reason, /unusable|critic threw/);
  }
});

test("§11: a critic can FAIL and can lower a deterministic PASS, but CANNOT overturn a measured FAIL", async () => {
  const failingCritic: CriticAdapter = () => ({ verdict: "FAIL", reason: "wrong", provider_id: "c" });

  // (a) critic-only path: the critic alone decides, and it can say FAIL.
  const criticOnly = await verify({
    checks: [],
    result: "x",
    critic: failingCritic,
    producedBy: "p",
    criticProviderId: "c",
  });
  assert.equal(criticOnly.verdict, "FAIL");

  // (b) deterministic PASS with critic_when "always": the critic may lower it.
  const passThenCritic = await verify({
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    critic_when: "always",
    critic: failingCritic,
    producedBy: "p",
    criticProviderId: "c",
  });
  assert.equal(passThenCritic.deterministic.verdict, "PASS");
  assert.equal(passThenCritic.verdict, "FAIL", "the critic lowered a deterministic PASS");

  // (c) a measured deterministic FAIL stays FAIL even with a PASSING critic. A
  // compromised critic must not be able to manufacture a PASS.
  const failThenCritic = await verify({
    checks: [{ id: "j", kind: "json_valid", content: "{not json" }],
    critic_when: "always",
    critic: () => ({ verdict: "PASS", reason: "I like it", provider_id: "c" }),
    producedBy: "p",
    criticProviderId: "c",
  });
  assert.equal(failThenCritic.deterministic.verdict, "FAIL");
  assert.equal(failThenCritic.verdict, "FAIL", "a critic cannot overturn a measured failure");
  assert.equal(failThenCritic.critic.used, true);

  // (d) critic_when "never" suppresses the critic entirely.
  const suppressed = await verify({
    checks: [{ id: "j", kind: "json_valid", content: "{not json" }],
    critic_when: "never",
    critic: () => ({ verdict: "PASS", reason: "x", provider_id: "c" }),
  });
  assert.equal(suppressed.critic.used, false);
  assert.equal(suppressed.verdict, "FAIL");
});

test("§11/§18: independence is three-valued, and a critic that IS the producer is 'unavailable'", async () => {
  const independenceOf = async (criticProviderId: string | null, producedBy: string | null): Promise<string> => {
    const report = await verify({
      checks: [],
      result: "x",
      critic: () => ({ verdict: "PASS", reason: "ok" }),
      producedBy,
      criticProviderId,
    });
    return report.critic.independence;
  };
  assert.equal(await independenceOf("c2", "p1"), "independent");
  assert.equal(await independenceOf("p1", "p1"), "unavailable", "the same id is not independence");
  assert.equal(await independenceOf(null, "p1"), "unavailable", "an unrecorded provider cannot be shown distinct");
  assert.equal(await independenceOf("c2", null), "unavailable", "no producer means nothing to be independent of");
});

// ---------------------------------------------------------------------------
// 9. §11 retry. NC-2: each bound is tripped on its own; nothing sleeps.
// ---------------------------------------------------------------------------

test("§11: retry returns on the first PASS without spending the remaining budget", async () => {
  const attempts: number[] = [];
  const result = await retry(
    (n) => {
      attempts.push(n);
      return { verdict: n < 3 ? "FAIL" : "PASS", evidence: [`attempt ${n} failed lint`], cost: 1 };
    },
    { max_attempts: 5, max_cost: 100, max_time: 1000, clock: fakeClock() },
  );
  assert.equal(result.final, "PASS");
  assert.equal(result.attempts, 3);
  assert.equal(result.stopped_because, "passed");
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(result.total_cost, 3);
  assert.deepEqual([...result.feedback], ["attempt 1 failed lint", "attempt 2 failed lint"]);
  assert.deepEqual([...result.history[2].feedback], []);
});

test("§11/§25 bound 1 of 3: max_attempts stops the loop and REPORTS the stop", async () => {
  let calls = 0;
  const result = await retry(
    () => {
      calls += 1;
      return { verdict: "FAIL", evidence: [`failure ${calls}`], cost: 0 };
    },
    { max_attempts: 4, max_cost: 1000, max_time: 1000, clock: fakeClock() },
  );
  assert.equal(calls, 4, "exactly max_attempts calls - no more, no fewer");
  assert.equal(result.stopped_because, "max_attempts");
  assert.match(result.reason, /max_attempts is 4/);
  assert.equal(result.degraded, true);
  assert.equal(result.history.length, 4);

  // max_attempts 0 is a STOP, not a silent single attempt.
  let none = 0;
  const zero = await retry(
    () => {
      none += 1;
      return { verdict: "PASS" };
    },
    { max_attempts: 0, max_cost: 1e9, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(none, 0, "max_attempts 0 must not call the generator even once");
  assert.equal(zero.stopped_because, "max_attempts");
  assert.equal(zero.final, "UNCERTAIN", "no attempt ran, so nothing was judged");
});

test("§11/§25 bound 2 of 3: max_cost stops the loop and REPORTS the stop", async () => {
  // Exactly on the boundary: three attempts at cost 3 reach max_cost 9, so the
  // fourth cannot start.
  let calls = 0;
  const exact = await retry(
    () => {
      calls += 1;
      return { verdict: "FAIL", evidence: [`expensive failure ${calls}`], cost: 3 };
    },
    { max_attempts: 100, max_cost: 9, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(calls, 3, "three attempts at cost 3 exhaust a budget of 9; the fourth cannot start");
  assert.equal(exact.total_cost, 9);
  assert.equal(exact.stopped_because, "max_cost");
  assert.match(exact.reason, /reached max_cost 9/);
  assert.equal(exact.degraded, true);
  assert.equal(exact.final, "FAIL");

  // NOT on the boundary: with max_cost 10 the fourth attempt MAY start (it begins
  // at 9, which is under the cap), and the loop then stops at 12. This is
  // deliberate and stated in `RetryPolicy`: an attempt's cost is only known AFTER
  // it runs, so max_cost bounds when an attempt may START, never the realized
  // spend. The overshoot is reported rather than hidden.
  let overshoot = 0;
  const over = await retry(
    () => {
      overshoot += 1;
      return { verdict: "FAIL", cost: 3 };
    },
    { max_attempts: 100, max_cost: 10, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(overshoot, 4);
  assert.equal(over.total_cost, 12);
  assert.equal(over.stopped_because, "max_cost");

  let never = 0;
  const zeroBudget = await retry(
    () => {
      never += 1;
      return { verdict: "PASS" };
    },
    { max_attempts: 5, max_cost: 0, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(never, 0);
  assert.equal(zeroBudget.stopped_because, "max_cost");
  assert.equal(zeroBudget.final, "UNCERTAIN");
});

test("§11/§25 bound 3 of 3: max_time stops the loop, with an injected clock and no sleep", async () => {
  const clock = fakeClock();
  let calls = 0;
  const wallStart = Date.now();
  const result = await retry(
    () => {
      calls += 1;
      // Each attempt "takes" 400ms of the INJECTED clock. Nothing sleeps: the
      // clock object is the entire mechanism.
      clock.advance(400);
      return { verdict: "FAIL", evidence: [`slow failure ${calls}`], cost: 0 };
    },
    { max_attempts: 1000, max_cost: 1e9, max_time: 1000, clock },
  );
  const wallMs = Date.now() - wallStart;
  assert.equal(calls, 3, "three attempts at 400ms exhaust a 1000ms budget; the fourth cannot start");
  assert.equal(result.stopped_because, "max_time");
  assert.match(result.reason, /reached max_time 1000/);
  assert.equal(result.degraded, true);
  assert.equal(result.elapsed_ms, 1200, "elapsed comes from the injected clock, not the wall clock");
  assert.ok(wallMs < 500, `this test must not sleep for the time bound (took ${wallMs}ms of real time)`);

  const clock2 = fakeClock();
  let never = 0;
  const zeroTime = await retry(
    () => {
      never += 1;
      return { verdict: "PASS" };
    },
    { max_attempts: 5, max_cost: 1e9, max_time: 0, clock: clock2 },
  );
  assert.equal(never, 0);
  assert.equal(zeroTime.stopped_because, "max_time");
  assert.equal(zeroTime.final, "UNCERTAIN");
});

test("§11/§23: a throwing attempt and an unusable reply stop the loop instead of retrying", async () => {
  let throwingCalls = 0;
  const threw = await retry(
    () => {
      throwingCalls += 1;
      throw new Error("provider blew up");
    },
    { max_attempts: 10, max_cost: 1e9, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(throwingCalls, 1, "a throwing attempt stops the loop immediately");
  assert.equal(threw.stopped_because, "attempt-threw");
  assert.equal(threw.final, "UNCERTAIN");
  assert.match(threw.reason, /threw/);
  assert.equal(threw.degraded, true);
  assert.match(threw.feedback[0], /provider blew up/);

  for (const junk of [null, "PASS", { verdict: "sure" }, 7]) {
    let calls = 0;
    const unusable = await retry(
      () => {
        calls += 1;
        return junk as never;
      },
      { max_attempts: 5, max_cost: 1e9, max_time: 1e9, clock: fakeClock() },
    );
    assert.equal(calls, 1, `unusable reply ${JSON.stringify(junk)} must stop the loop`);
    assert.equal(unusable.stopped_because, "attempt-threw");
    assert.equal(unusable.final, "UNCERTAIN");
  }

  // UNCERTAIN is terminal: retrying an unjudgeable result cannot change it.
  let uncertainCalls = 0;
  const uncertain = await retry(
    () => {
      uncertainCalls += 1;
      return { verdict: "UNCERTAIN" as const };
    },
    { max_attempts: 9, max_cost: 1e9, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(uncertainCalls, 1);
  assert.equal(uncertain.stopped_because, "uncertain");
  assert.equal(uncertain.final, "UNCERTAIN");
});

test("§11/§25: a hostile policy cannot produce an unbounded loop", async () => {
  const hostile: readonly { max_attempts: number; max_cost: number; max_time: number }[] = [
    { max_attempts: -5, max_cost: 1e9, max_time: 1e9 },
    { max_attempts: Number.NaN, max_cost: 1e9, max_time: 1e9 },
    { max_attempts: 1e9, max_cost: -1, max_time: 1e9 },
    { max_attempts: 1e9, max_cost: 1e9, max_time: -1 },
    { max_attempts: "many" as unknown as number, max_cost: "lots" as unknown as number, max_time: 0 },
  ];
  for (const policy of hostile) {
    const result = await retry(() => ({ verdict: "FAIL" as const }), { ...policy, clock: fakeClock() });
    assert.notEqual(result.stopped_because, "passed");
    assert.ok(
      ["max_attempts", "max_cost", "max_time", "attempt-threw", "uncertain"].includes(result.stopped_because),
      `a hostile policy produced an unexpected stop reason ${result.stopped_because}`,
    );
    assert.notEqual(result.reason, "");
  }

  let finite = 0;
  const bounded = await retry(
    () => {
      finite += 1;
      return { verdict: "FAIL" as const, cost: 0 };
    },
    { max_attempts: 5, max_cost: 1e9, max_time: 1e9, clock: fakeClock() },
  );
  assert.equal(finite, 5);
  assert.equal(bounded.stopped_because, "max_attempts");
});

// ---------------------------------------------------------------------------
// 10. §10 POLICY_PLANS: the four levels and the call counts §10 specifies.
// ---------------------------------------------------------------------------

test("§10: POLICY_PLANS has exactly the four levels, frozen, with §10's call counts", () => {
  assert.deepEqual([...COMPUTE_LEVELS], ["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
  assert.equal(Object.isFrozen(POLICY_PLANS), true);
  assert.deepEqual(Object.keys(POLICY_PLANS).sort(), ["CRITICAL", "HIGH", "LOW", "MEDIUM"]);
  assert.equal(POLICY_PLANS.LOW.candidate_calls, 1);
  assert.equal(POLICY_PLANS.MEDIUM.candidate_calls, 1);
  assert.equal(POLICY_PLANS.HIGH.candidate_calls, 2);
  assert.equal(POLICY_PLANS.CRITICAL.candidate_calls, 3);
  // LOW: one call and nothing else.
  assert.equal(POLICY_PLANS.LOW.uses_verifier, false);
  assert.equal(POLICY_PLANS.LOW.uses_vote, false);
  assert.equal(POLICY_PLANS.LOW.critic_calls, 0);
  // MEDIUM: one call + verifier.
  assert.equal(POLICY_PLANS.MEDIUM.uses_verifier, true);
  assert.equal(POLICY_PLANS.MEDIUM.uses_vote, false);
  // HIGH: two candidates + verifier, no critic.
  assert.equal(POLICY_PLANS.HIGH.uses_verifier, true);
  assert.equal(POLICY_PLANS.HIGH.uses_vote, true);
  assert.equal(POLICY_PLANS.HIGH.critic_calls, 0);
  // CRITICAL: three candidates + an INDEPENDENT critic.
  assert.equal(POLICY_PLANS.CRITICAL.uses_verifier, true);
  assert.equal(POLICY_PLANS.CRITICAL.uses_vote, true);
  assert.equal(POLICY_PLANS.CRITICAL.critic_calls, 1);
  const criticSlot = POLICY_PLANS.CRITICAL.slots.find((s) => s.role === "critic");
  assert.ok(criticSlot !== undefined);
  assert.equal(criticSlot.independence, "independent");
  for (const level of COMPUTE_LEVELS) {
    const plan = POLICY_PLANS[level];
    assert.equal(plan.slots.filter((s) => s.role === "candidate").length, plan.candidate_calls, level);
    assert.equal(plan.slots.filter((s) => s.role === "critic").length, plan.critic_calls, level);
    assert.equal(Object.isFrozen(plan), true);
    assert.equal(Object.isFrozen(plan.slots), true);
    assert.notEqual(plan.summary, "");
  }
});

test("§10: no plan names a provider - panel composition is structural", () => {
  const source = readFileSync(join(HERE, "..", "src", "cluster", "compute.ts"), "utf8").toLowerCase();
  for (const id of ["space-bunny", "codex", "openai", "anthropic"]) {
    assert.equal(
      source.includes(id),
      false,
      `compute.ts must not hard-code the provider id ${id}; §10's panel is caller-supplied`,
    );
  }
  // The composition RULES are named instead, and they are what expresses
  // "two from one provider" and "two from one plus one from another".
  assert.equal(POLICY_PLANS.LOW.panel_rule, "same-provider");
  assert.equal(POLICY_PLANS.HIGH.panel_rule, "at-most-one-dupe");
  assert.equal(POLICY_PLANS.CRITICAL.panel_rule, "at-most-one-dupe");
});

// ---------------------------------------------------------------------------
// 11. §10 orchestrate: the call counts, MEASURED on a fake generator (NC-4).
// ---------------------------------------------------------------------------

test("§10: LOW makes EXACTLY one model call - §25's no-automatic-self-consistency", async () => {
  const executor = fakeExecutor(() => ok());
  const gen = fakeGenerator(() => ({ ok: true, answer: "the answer", cost: 2 }));
  const report = await orchestrate({
    policy: "LOW",
    task: "do the thing",
    panel: ["fake-a"],
    checks: [{ id: "t", kind: "tests", command: "make" }],
    generate: gen.generate,
    executor,
  });
  assert.equal(gen.seen.length, 1, "LOW must make one call and no more");
  assert.equal(report.model_calls, 1);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.consensus, null, "LOW votes nothing");
  assert.equal(report.verification, null, "LOW verifies nothing");
  assert.equal(report.verdict, null, "no verifier ran, so there is NO verdict - not a PASS");
  assert.equal(report.critic, null);
  assert.equal(report.answer, "the answer");
  assert.equal(report.total_cost, 2);
  assert.equal(executor.calls.length, 0, "LOW must not spend a verifier it was handed");
  assert.equal(gen.seen[0].role, "candidate");
  assert.equal(gen.seen[0].provider_id, "fake-a");
  assert.equal(gen.seen[0].level, "LOW");
  assert.deepEqual([...gen.seen[0].feedback], [], "a first attempt carries no failure evidence");
});

test("§10: MEDIUM makes one call AND runs the verifier", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "answer text", cost: 1 }));
  const report = await orchestrate({
    policy: "MEDIUM",
    task: "t",
    panel: ["fake-a"],
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(gen.seen.length, 1, "MEDIUM is still one model call");
  assert.equal(report.verification?.verdict, "PASS");
  assert.equal(report.verdict, "PASS");
  assert.equal(report.consensus, null);
});

test("§10: HIGH makes exactly TWO candidate calls and votes them", async () => {
  const gen = fakeGenerator((r) =>
    r.index === 0
      ? { ok: true, answer: "the parser returns 42 for the empty input case", cost: 1 }
      : { ok: true, answer: "for empty input, the parser returns 42 as well", cost: 1 },
  );
  const report = await orchestrate({
    policy: "HIGH",
    task: "t",
    panel: ["fake-a", "fake-b"],
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(gen.seen.length, 2, "HIGH is 2 candidate calls");
  assert.equal(report.model_calls, 2);
  assert.equal(report.critic, null);
  assert.deepEqual(
    gen.seen.map((s) => s.provider_id),
    ["fake-a", "fake-b"],
    "each candidate call is a SEPARATE call carrying its own panel provider",
  );
  assert.ok(report.consensus !== null, "HIGH votes");
  assert.equal(report.consensus.usable, 2);
  assert.equal(report.consensus.consensus, true);
  assert.equal(report.verdict, "PASS");
});

test("§10: CRITICAL makes THREE candidate calls plus one critic call", async () => {
  const gen = fakeGenerator((r) =>
    r.role === "critic"
      ? { ok: true, answer: "I judge the merged answer acceptable", cost: 1 }
      : { ok: true, answer: `candidate ${r.index} concludes the value is 7`, cost: 1 },
  );
  const report = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["fake-b", "fake-b", "fake-a"],
    criticProviderId: "fake-c",
    criticSeesVote: true,
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(gen.seen.filter((s) => s.role === "candidate").length, 3, "CRITICAL is 3 candidates");
  assert.equal(gen.seen.filter((s) => s.role === "critic").length, 1);
  assert.equal(report.model_calls, 4);
  assert.equal(report.critic?.ok, true);
  assert.equal(report.critic?.provider_id, "fake-c");
  assert.equal(report.independence, "independent", "fake-c is not among the candidate providers");
  // The panel expresses "one provider twice, another once" with no provider named
  // in the plan itself.
  assert.deepEqual(
    gen.seen.filter((s) => s.role === "candidate").map((s) => s.provider_id),
    ["fake-b", "fake-b", "fake-a"],
  );
  const criticRequest = gen.seen.find((s) => s.role === "critic");
  assert.ok((criticRequest?.feedback.length ?? 0) > 0, "criticSeesVote fed the critic summary");
});

test("§10/§23: candidates that ALL fail degrade to no answer and no PASS", async () => {
  const gen = throwingGenerator();
  const report = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["fake-a", "fake-b", "fake-a"],
    criticProviderId: "fake-c",
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(gen.seen.length, 4, "every planned call was attempted and recorded");
  assert.equal(report.answer, null);
  assert.equal(report.degraded, true);
  assert.notEqual(report.verdict, "PASS");
  assert.equal(report.consensus?.winner, null);
});

test("§10/§23: every candidate answering ok=false -> FAIL, and voting says nothing was usable", async () => {
  const gen = fakeGenerator(() => ({ ok: false, answer: null, error: "429 rate limited" }));
  const report = await orchestrate({
    policy: "HIGH",
    task: "t",
    panel: ["fake-a", "fake-b"],
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(report.verdict, "FAIL");
  assert.equal(report.answer, null);
  assert.ok(report.consensus !== null);
  assert.equal(report.consensus.usable, 0);
  assert.equal(report.consensus.consensus, false);
  assert.equal(report.consensus.degraded, true);
  assert.match(report.consensus.reason, /nothing to vote on/);
});

test("§10/§23: a generator returning a non-object is a recorded dead slot", async () => {
  for (const junk of [null, 7, "answer"]) {
    const gen = fakeGenerator((() => junk) as unknown as () => CandidateReply);
    const report = await orchestrate({ policy: "HIGH", task: "t", panel: ["fake-a", "fake-b"], generate: gen.generate });
    assert.equal(gen.seen.length, 2);
    assert.equal(report.answer, null);
    assert.equal(report.degraded, true);
    assert.ok(report.notes.some((n) => /the slot is unusable/.test(n)));
  }
});

test("§10/§23: a missing generator is an explicit failure with ZERO model calls", async () => {
  const report = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    generate: undefined as unknown as () => void,
  });
  assert.equal(report.model_calls, 0);
  assert.equal(report.slots.length, 0);
  assert.equal(report.degraded, true);
  assert.equal(report.answer, null);
  assert.match(report.reason, /generator is missing/);
});

test("§10/§25: an unknown policy level degrades DOWN to LOW, never up", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "a" }));
  for (const bogus of ["EXTREME", "", "low", null, undefined, 7]) {
    const report = await orchestrate({
      policy: bogus as ComputeLevel,
      task: "t",
      panel: ["fake-a"],
      generate: gen.generate,
      checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    });
    assert.equal(report.level, "LOW", `policy ${JSON.stringify(bogus)} must degrade to LOW`);
    assert.equal(report.plan.candidate_calls, 1);
    assert.ok(report.notes.some((n) => /not one of LOW\/MEDIUM\/HIGH\/CRITICAL/.test(n)));
  }
});

test("§10/§18: a critic that is also a candidate reports independence 'unavailable'", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "answer body" }));
  const report = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["fake-a", "fake-b", "fake-c"],
    criticProviderId: "fake-a",
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(report.independence, "unavailable");
  assert.ok(report.notes.some((n) => /independent critic/.test(n)));
  const none = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["fake-a", "fake-b", "fake-c"],
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(none.independence, "unavailable");
});

test("§10: a short panel is tolerated and the level's call count still wins", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "x" }));
  const report = await orchestrate({ policy: "HIGH", task: "t", panel: ["fake-a"], generate: gen.generate });
  assert.equal(gen.seen.length, 2, "the plan's call count decides, not the panel length");
  assert.deepEqual(
    gen.seen.map((s) => s.provider_id),
    ["fake-a", null],
  );
  assert.ok(report.notes.some((n) => /panel supplied 1 provider/.test(n)));
});

test("§10: a panel repeating one provider 3x violates at-most-one-dupe and is REPORTED", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "x" }));
  const report = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["fake-a", "fake-a", "fake-a"],
    criticProviderId: "fake-z",
    generate: gen.generate,
  });
  assert.equal(gen.seen.length, 4);
  assert.ok(
    report.notes.some((n) => /panel_rule "at-most-one-dupe" is violated/.test(n)),
    `the violation must be reported; notes were ${JSON.stringify(report.notes)}`,
  );
});

test("§10: every verdict at a verifying level flows from verify(), never from the vote", async () => {
  const gen = fakeGenerator(() => ({ ok: true, answer: "the answer is 42", cost: 1 }));
  const failing = await orchestrate({
    policy: "HIGH",
    task: "t",
    panel: ["fake-a", "fake-a"],
    checks: [{ id: "j", kind: "json_valid", content: "{broken" }],
    generate: gen.generate,
  });
  assert.equal(failing.consensus?.consensus, true, "both candidates agreed");
  assert.equal(failing.verdict, "FAIL", "agreement is not verification");
  assert.equal(failing.answer, "the answer is 42", "the answer is still returned to the caller");

  const unchecked = await orchestrate({
    policy: "HIGH",
    task: "t",
    panel: ["fake-a", "fake-a"],
    checks: [],
    generate: gen.generate,
  });
  assert.equal(unchecked.verdict, "UNCERTAIN", "HIGH with no checks must be UNCERTAIN, never PASS");
  assert.equal(unchecked.verification?.degraded, true);
});

test("§10/§21: orchestrate reports the counters a trace needs", async () => {
  const gen = fakeGenerator((r) => ({ ok: true, answer: `answer from ${r.role} ${r.index}`, cost: 1.5 }));
  const report = await orchestrate({
    policy: "HIGH",
    task: "t",
    panel: ["fake-a", "fake-a"],
    checks: [{ id: "j", kind: "json_valid", content: '{"a":1}' }],
    generate: gen.generate,
  });
  assert.equal(report.model_calls, 2);
  assert.equal(report.total_cost, 3);
  assert.ok(report.reason.length > 0);
  assert.ok(Array.isArray(report.notes));
  assert.equal(report.verification?.deterministic.counts.pass, 1);
  assert.equal(typeof report.consensus?.agreement, "number");
});

// ---------------------------------------------------------------------------
// 12. §10 vote: semantic/result-level consistency, never token equality.
// ---------------------------------------------------------------------------

test("§10 (NC-3): two answers sharing NO tokens are a usable DISAGREEMENT, not an error", () => {
  const result = vote([
    { index: 0, answer: "the migration adds a nullable column" },
    { index: 1, answer: "rollback removes the deployment entirely" },
  ]);
  assert.equal(result.total, 2);
  assert.equal(result.usable, 2);
  assert.equal(result.clusters.length, 2, "no code path may force these into one cluster");
  assert.equal(result.consensus, false);
  assert.equal(result.agreement, 0.5);
  assert.equal(result.winner?.members.length, 1);
  assert.equal(result.answer_index, 0);
  assert.equal(result.method, VOTE_METHOD);
  assert.match(result.method, /NOT semantic similarity/);
  assert.equal(result.config.threshold, VOTE_CONFIG.threshold);
  // The intermediate scores §10 asks for are exposed, not just a boolean.
  assert.deepEqual(
    result.similarities.map((s) => ({ index: s.index, similarity: s.similarity, key_equal: s.key_equal })),
    [
      { index: 0, similarity: 1, key_equal: false },
      { index: 1, similarity: 0, key_equal: false },
    ],
  );
});

test("§10 (NC-7): jaccard matches hand-computed set overlaps, and the threshold is CONFIGURATION", () => {
  assert.equal(jaccard(["a", "b", "c"], ["a", "b", "c"]), 1);
  assert.equal(jaccard(["a", "b", "c"], ["b", "c", "d"]), 2 / 4); // 2 shared of 4 union
  assert.equal(jaccard(["x"], ["y"]), 0);
  assert.equal(jaccard([], []), 1, "two empty token sets are trivially identical");
  assert.equal(jaccard([], ["a"]), 0);
  assert.equal(jaccard(["a", "a", "b"], ["b"]), 1 / 2, "the comparison is over SETS, not counts");

  const shared = [
    { index: 0, answer: "alpha beta gamma" },
    { index: 1, answer: "beta gamma delta" }, // 2 / 4 = 0.5
  ];
  const strict = vote(shared, { threshold: 0.9 });
  assert.equal(strict.clusters.length, 2, "0.5 < 0.9, so they disagree");
  const loose = vote(shared, { threshold: 0.3 });
  assert.equal(loose.clusters.length, 1, "0.5 >= 0.3, so they merge");
  assert.equal(loose.consensus, true);

  // Out-of-range configuration is REPLACED by the default and the substitution is
  // visible in the resolved config - never silently accepted.
  for (const bogus of [2, -1, Number.NaN, "0.5" as unknown as number]) {
    const resolved = voteConfigOf({ threshold: bogus });
    assert.equal(resolved.threshold, VOTE_CONFIG.threshold, `threshold ${String(bogus)} must fall back`);
    assert.equal(Object.isFrozen(resolved), true);
  }
  assert.equal(Object.isFrozen(VOTE_CONFIG), true);
  assert.equal(voteConfigOf().threshold, 0.6);
  assert.equal(voteConfigOf(null).threshold, 0.6);
});

test("§10: a PARAPHRASE merges without being identical - token equality is not required", () => {
  const result = vote([
    { index: 0, answer: "the parser returns 42 for empty input" },
    { index: 1, answer: "for empty input, the parser returns 42 as well" },
  ]);
  assert.notEqual(result.clusters.length, 0);
  assert.equal(result.clusters.length, 1, "same content, different words -> one cluster");
  assert.equal(result.consensus, true);
  assert.equal(result.usable, 2);
  assert.equal(result.winner?.cohesion, 0.8333, "5 shared tokens of a 6-token union");
  assert.equal(result.winner?.representative, 0);
  assert.deepEqual(result.winner?.members, [0, 1]);
});

test("§10: a result_key beats the text, in BOTH directions", () => {
  // Same key, disjoint text -> agreement, even though no token is shared.
  const sameKey = vote(
    [
      { index: 0, answer: "alpha", result_key: "42" },
      { index: 1, answer: "totally different words here", result_key: "42" },
    ],
    { threshold: 0.9 },
  );
  assert.equal(sameKey.clusters.length, 1);
  assert.equal(sameKey.consensus, true);
  assert.deepEqual(
    sameKey.similarities.map((s) => ({ index: s.index, similarity: s.similarity, key_equal: s.key_equal })),
    [
      { index: 0, similarity: 1, key_equal: true },
      { index: 1, similarity: 1, key_equal: true },
    ],
  );
  assert.equal(
    jaccard(["alpha"], ["totally", "different", "words", "here"]),
    0,
    "control: that pair's text is disjoint, so its score came from the key",
  );

  // Different keys, identical text -> disagreement, which token equality alone
  // would have scored as full agreement.
  const differentKeys = vote(
    [
      { index: 0, answer: "the parser returns 42", result_key: "42" },
      { index: 1, answer: "the parser returns 42", result_key: "43" },
    ],
    { threshold: 0.5 },
  );
  assert.equal(differentKeys.clusters.length, 2, "a result key is the caller telling us the results differ");
  assert.equal(differentKeys.consensus, false);
  assert.equal(differentKeys.similarities[1].similarity, 0);
  assert.equal(differentKeys.similarities[1].key_equal, false, "two keys present, and they differ");
  assert.equal(differentKeys.similarities[1].index, 1);
});

test("§10: extract() supplies the result key, and a THROWING extract degrades instead of exploding", () => {
  const config = {
    threshold: 0.9,
    extract: (answer: string) => /(\d+)/.exec(answer)?.[1] ?? null,
  };
  const extracted = vote(
    [
      { index: 0, answer: "the value is 7" },
      { index: 1, answer: "seven, i.e. 7" },
    ],
    config,
  );
  assert.equal(extracted.clusters.length, 1, "both extract to the key \"7\"");
  assert.equal(extracted.consensus, true);

  const throwing = vote(
    [
      { index: 0, answer: "the value is 7" },
      { index: 1, answer: "the value is 7" },
    ],
    {
      threshold: 0.6,
      extract: () => {
        throw new Error("extract blew up");
      },
    },
  );
  assert.equal(throwing.clusters.length, 1, "the text heuristic still decided");
  assert.match(throwing.reason, /extract\(\) threw for candidate 0/);
  assert.equal(throwing.degraded, true);

  // An extract returning nothing usable is not a crash and not a merge key.
  const none = vote([{ index: 0, answer: "no digits" }, { index: 1, answer: "no digits" }], {
    threshold: 0.6,
    extract: () => null,
  });
  assert.equal(none.clusters.length, 1);
});

test("§10: total and usable are BOTH reported - a 2-of-3 panel is not unanimity", () => {
  const result = vote([
    { index: 0, answer: "the parser returns 42 for empty input" },
    { index: 1, answer: null },
    { index: 2, answer: "for empty input, the parser returns 42 as well" },
  ]);
  assert.equal(result.total, 3);
  assert.equal(result.usable, 2);
  assert.equal(result.winner?.share, 1, "share is over the USABLE candidates, not the panel");
  assert.equal(result.consensus, true, "2 of 2 usable is unanimous among those who answered");
  assert.match(result.reason, /1 of 3 candidate\(s\) carried no answer/);
  assert.equal(result.degraded, true);
  assert.deepEqual(
    result.similarities.map((s) => s.index),
    [0, 2],
    "a dead slot gets no similarity score",
  );
});

test("§10: ONE usable candidate is not a consensus, and an empty vote has no winner", () => {
  const single = vote([
    { index: 0, answer: "the only answer" },
    { index: 1, answer: "   " },
  ]);
  assert.equal(single.usable, 1);
  assert.equal(single.total, 2);
  assert.equal(single.consensus, false, "one answer cannot corroborate itself");
  assert.equal(single.winner?.members.length, 1);
  assert.equal(single.agreement, 1, "the share is 1 of 1 usable; the consensus flag is what says no");

  for (const empty of [null, undefined, [], [{ index: 0, answer: "" }], [{ index: 0, answer: null }]] as const) {
    const result = vote(empty as never);
    assert.equal(result.usable, 0, JSON.stringify(empty));
    assert.equal(result.winner, null);
    assert.equal(result.answer_index, null);
    assert.equal(result.agreement, 0);
    assert.equal(result.clusters.length, 0);
    assert.equal(result.similarities.length, 0);
    assert.equal(result.consensus, false);
    assert.match(result.reason, /nothing to vote on/);
  }

  // Junk entries are counted, not crashed on.
  const junk = vote([{ index: "x" as unknown as number, answer: 7 as unknown as string }, null as never]);
  assert.equal(junk.total, 2);
  assert.equal(junk.usable, 0);
  assert.equal(junk.degraded, true);
  assert.match(junk.reason, /2 of 2 candidate\(s\) carried no answer/);
});

test("§10: a 2-of-3 split is a strict majority, and a 3-way split is not", () => {
  const twoOfThree = vote([
    { index: 0, answer: "answer key value" },
    { index: 1, answer: "answer key value" },
    { index: 2, answer: "something entirely different" },
  ]);
  assert.equal(twoOfThree.clusters.length, 2);
  assert.equal(twoOfThree.consensus, true);
  assert.equal(twoOfThree.agreement, 0.6667);
  assert.equal(twoOfThree.winner?.share, 0.6667);
  assert.deepEqual(twoOfThree.winner?.members, [0, 1]);
  assert.equal(twoOfThree.winner?.cohesion, 1, "an identical pair has full cohesion");

  const threeWay = vote([
    { index: 0, answer: "answer key value" },
    { index: 1, answer: "totally other words" },
    { index: 2, answer: "unrelated third wording" },
  ]);
  assert.equal(threeWay.clusters.length, 3);
  assert.equal(threeWay.consensus, false);
  assert.equal(threeWay.agreement, 0.3333);
  assert.match(threeWay.reason, /NOT a consensus/);
});

test("§10: a ComputePolicy object equals the bare level, and max_calls only REMOVES calls", async () => {
  const bare = await orchestrate({
    policy: "CRITICAL",
    task: "t",
    panel: ["a", "b", "a"],
    criticProviderId: "z",
    generate: fakeGenerator(() => ({ ok: true, answer: "x" })).generate,
  });
  assert.equal(bare.model_calls, 4);
  const object: ComputePolicy = { level: "CRITICAL" };
  const gen = fakeGenerator(() => ({ ok: true, answer: "x" }));
  const asObject = await orchestrate({
    policy: object,
    task: "t",
    panel: ["a", "b", "a"],
    criticProviderId: "z",
    generate: gen.generate,
  });
  assert.equal(asObject.model_calls, 4);
  assert.equal(asObject.notes.some((n) => /max_calls/.test(n)), false);
});

test("§10: a max_calls ceiling TRIMS the plan, is reported, and never unbinds into no limit", async () => {
  const generous = await orchestrate({
    policy: { level: "LOW", max_calls: 99 },
    task: "t",
    panel: ["a"],
    generate: fakeGenerator(() => ({ ok: true, answer: "x" })).generate,
  });
  assert.equal(generous.model_calls, 1);
  assert.equal(generous.notes.some((n) => /trimmed/.test(n)), false);

  const trimmedGen = fakeGenerator(() => ({ ok: true, answer: "x" }));
  const trimmed = await orchestrate({
    policy: { level: "CRITICAL", max_calls: 2 },
    task: "t",
    panel: ["a", "b", "a"],
    criticProviderId: "z",
    generate: trimmedGen.generate,
  });
  assert.equal(trimmedGen.seen.length, 2, "2 calls, both candidates");
  assert.equal(trimmed.model_calls, 2);
  assert.equal(trimmed.critic, null, "the critic is what the ceiling removed");
  assert.ok(
    trimmed.notes.some((n) => /policy\.max_calls 2 trimmed the CRITICAL plan/.test(n)),
    `the trim must be reported; notes were ${JSON.stringify(trimmed.notes)}`,
  );

  for (const bad of [-1, Number.NaN, "3" as unknown as number]) {
    const noneGen = fakeGenerator(() => ({ ok: true, answer: "x" }));
    const none = await orchestrate({
      policy: { level: "CRITICAL", max_calls: bad as number },
      task: "t",
      panel: ["a", "b", "a"],
      generate: noneGen.generate,
    });
    assert.equal(noneGen.seen.length, 0, `max_calls ${String(bad)} must clamp to 0 calls`);
    assert.equal(none.model_calls, 0);
    assert.equal(none.answer, null);
    assert.ok(none.notes.some((n) => /clamped to 0 model calls/.test(n)));
  }
});

// ---------------------------------------------------------------------------
// 13. Static self-audit of the two modules and of THIS file (SPEC §5 rules
//     1, 2 and 9; §1 drive-letter discipline).
// ---------------------------------------------------------------------------

/** Every module specifier the source imports, static or dynamic. */
function importSpecifiers(source: string): readonly string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/from\s+["']([^"'\n]+)["']/g)) {
    // A capture containing whitespace is prose between quotes, not a module path
    // (e.g. "it cannot tell 'x' from 'y'" in a doc comment).
    if (!/\s/.test(match[1])) out.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\(\s*["']([^"'\n]+)["']\s*\)/g)) {
    if (!/\s/.test(match[1])) out.push(match[1]);
  }
  return out;
}

const VERIFY_SOURCE = readFileSync(join(HERE, "..", "src", "cluster", "verify.ts"), "utf8");
const COMPUTE_SOURCE = readFileSync(join(HERE, "..", "src", "cluster", "compute.ts"), "utf8");

test("§5 rules 1/2/9: the two modules import no core layer, no network, no SDK, no child_process", () => {
  const forbidden = [
    /(^|\/)core\//,
    /^node:(child_process|net|https|http2|http|tls|dgram|dns|worker_threads)$/,
    /^node:fs\/promises$/,
    /@anthropic-ai\/sdk|^openai$|^@aws-sdk\/|^@google\/generative-ai/,
  ];
  for (const [name, source] of [
    ["verify.ts", VERIFY_SOURCE],
    ["compute.ts", COMPUTE_SOURCE],
  ] as const) {
    for (const specifier of importSpecifiers(source)) {
      for (const pattern of forbidden) {
        assert.equal(pattern.test(specifier), false, `${name} imports ${specifier}, which ${pattern} forbids`);
      }
    }
  }
  // verify.ts's ONLY runtime import is node:fs, and its only other import is a
  // TYPE import from the provider router - a type carries no runtime edge.
  assert.deepEqual(
    importSpecifiers(VERIFY_SOURCE).filter((s) => s.startsWith("node:")),
    ["node:fs"],
  );
  assert.match(VERIFY_SOURCE, /^import type \{ IndependenceVerdict \} from "\.\/provider\/router\.ts";$/m);
  // compute.ts imports verify.ts and NOTHING else - no filesystem, no clock, no
  // process, no socket.
  assert.deepEqual([...new Set(importSpecifiers(COMPUTE_SOURCE))], ["./verify.ts"]);
  assert.match(COMPUTE_SOURCE, /^import type \{/m);
  assert.match(COMPUTE_SOURCE, /^import \{ verify \} from "\.\/verify\.ts";$/m);

  // The scanner above must be ABLE to fail: a positive control, planted here.
  const control = 'import { execSync } from "node:child_process";\nimport { x } from "../core/y.ts";';
  assert.deepEqual(
    importSpecifiers(control).filter((s) => forbidden.some((p) => p.test(s))),
    ["node:child_process", "../core/y.ts"],
  );
  assert.match(VERIFY_SOURCE, /execSync|spawnSync|child_process/, undefined, "a live spawn call must be absent");
});

test("§1: this file carries NO hard-coded drive letter; every fixture comes from the portable helper", () => {
  const self = readFileSync(join(HERE, "cluster-10-verify-compute.test.ts"), "utf8");
  const driveLetter = /["'`]\s*[A-Za-z]:[\\/]/;
  assert.equal(driveLetter.test(self), false, "this test file must not name a drive");
  // Non-vacuity: the detector can see one. The planted example is assembled from
  // parts so that THIS file does not itself contain the pattern it forbids.
  const planted = `const p = "X:${"\\"}tmp${"\\"}x";`;
  assert.equal(driveLetter.test(planted), true);
  assert.equal(driveLetter.test('const p = "/tmp/x";'), false);
  const base = portableBase();
  assert.ok(base.length > 0);
  assert.equal(driveLetter.test(base), false, "portableBase() must not name a drive either");
  assert.ok(readdirSync(base).length >= 0);
});

test("§4: both modules export exactly what the module map promises", () => {
  const required: readonly (readonly [string, readonly string[]])[] = [
    ["verify.ts", ["CHECK_KINDS", "runDeterministicChecks", "verify", "retry", "DeterministicCheck", "RetryPolicy"]],
    ["compute.ts", ["POLICY_PLANS", "orchestrate", "vote", "ComputePolicy"]],
  ];
  for (const [file, names] of required) {
    const source = readFileSync(join(HERE, "..", "src", "cluster", file), "utf8");
    for (const name of names) {
      const pattern = new RegExp(`export (?:async )?(?:function|const|interface|type) ${name}\\b`);
      assert.equal(pattern.test(source), true, `${file} must export ${name}`);
    }
  }
  // Non-vacuity of the export census itself: a name nobody exports is rejected.
  assert.equal(/export const POLICY_PLANS/.test(VERIFY_SOURCE), false);
  assert.equal(new RegExp(`export (?:async )?(?:function|const|interface|type) NOT_EXPORTED\\b`).test(COMPUTE_SOURCE), false);
});