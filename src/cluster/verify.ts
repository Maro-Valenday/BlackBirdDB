/**
 * §11 VERIFIER / CRITIC - the universal verification pipeline
 * (TASK.md §11; SPEC-3.0-CLUSTER.md §4 order 10, §5 rules 3/4/6/7).
 *
 * WHAT §11 ASKS FOR, VERBATIM
 * ---------------------------
 *   model result -> deterministic verifier -> optional critic model -> PASS / FAIL / UNCERTAIN
 *
 * with these deterministic checks available:
 *
 *   build, tests, lint, HTTP probe, file existence, JSON validation,
 *   schema validation, SQL checks, custom commands
 *
 * and this retry policy:
 *
 *   FAIL -> send the failure evidence back to the model -> retry
 *   bounded by max_attempts, max_cost, max_time. "No infinite retries."
 *
 * THE THREE-STATE VERDICT IS THE POINT
 * ------------------------------------
 * `UNCERTAIN` is not a synonym for `FAIL` and not a synonym for `PASS`. It means
 * exactly one thing: *we could not tell*. Every route into it is therefore a
 * route where the alternative would have been a claim nobody made:
 *
 *   - no checks were supplied at all (an empty pass is not a pass)
 *   - a check kind that needs an injected dependency was reached without it
 *     (`http_probe` with no prober, a command check with no executor)
 *   - the injected dependency itself failed
 *   - the task has no deterministic verifier, a critic was required, and no
 *     critic adapter is available
 *   - the critic adapter threw, or returned something that is not a verdict
 *
 * `PASS` is reachable ONLY from real evidence: at least one check ran, every
 * check that ran passed, and - when a critic is consulted on top - the critic
 * did not contradict it. There is no code path that produces `PASS` without an
 * observation behind it.
 *
 * WHY COMMANDS ARE AN INJECTED EXECUTOR, NOT `execSync`
 * ------------------------------------------------------
 * `build`, `tests`, `lint` and `custom_command` are expressed here as
 * (command, args) PAIRS plus an expectation about the exit code. This file does
 * NOT import `node:child_process`, `node:net`, or anything else that could spawn
 * a process or open a socket. A caller injects a `CommandExecutor`; a test injects
 * a fake one and counts invocations. That is deliberate for three reasons:
 *
 *   1. SPEC §5 rule 2 keeps this repository at zero runtime dependencies, and a
 *      `child_process` call inside a library function makes a pure module impure
 *      and un-comparable across machines.
 *   2. There is no build system, no linter and no test runner on this host, so any
 *      real invocation in a test would assert something about the host that the
 *      test cannot control.
 *   3. An injected executor is what makes the check honest: the exit code that
 *      decides PASS/FAIL is the one the CALLER's runner returned, and the test
 *      can prove which call produced it.
 *
 * `file_exists`, `json_valid`, `schema` and `sql` need no external process, so
 * they ARE genuinely implemented in-process against real files. `http_probe` is
 * the one check whose subject is a socket, and it is therefore injected too - a
 * module that reached for the network here would break SPEC §5 rule 9 in the
 * tests themselves.
 *
 * RETRY BOUNDS ARE EARNED, NOT DECLARED
 * -------------------------------------
 * `retry()` is the only place that loops, and it cannot loop forever: every
 * iteration either returns or trips one of `max_attempts` / `max_cost` /
 * `max_time`, and the trip is REPORTED in `stopped_because` plus a sentence in
 * `reason`. A stop is never silent, and a bound that is never exercised is not a
 * bound - `tests/cluster-10-verify-compute.test.ts` trips each of the three
 * independently, with an injected clock for the time bound so no test sleeps.
 *
 * Pure: no clock (it is `RetryPolicy.clock`, injected), no randomness, no
 * module-level mutable state, no database. It imports one thing from the
 * provider layer - the `IndependenceVerdict` TYPE - because §18's three-valued
 * independence (`independent | not-required | unavailable`) is exactly the shape
 * §11 needs for "we could not get an independent critic", and inventing a second
 * two-valued boolean here would be a parallel provider vocabulary.
 */

import { readFileSync, statSync } from "node:fs";

import type { IndependenceVerdict } from "./provider/router.ts";

/**
 * The single Node-builtin dependency, funnelled through one object.
 *
 * `file_exists`, `json_valid` and `schema` must touch a real filesystem to be
 * worth anything - a check that reads a fixture from a temp directory is the only
 * honest proof they work. Every call into it is guarded at the call site, because
 * a path can throw (invalid characters, over-long names) and SPEC §23 says a
 * failing check must not take the pipeline down.
 */
const fs = { readFileSync, statSync };

// ---------------------------------------------------------------------------
// §11 vocabulary
// ---------------------------------------------------------------------------

/**
 * The nine checks §11 lists, closed and frozen. Order is §11's order.
 *
 * `build | tests | lint | http_probe | file_exists | json_valid | schema | sql |
 * custom_command`
 */
const CHECK_KIND_LIST = [
  "build",
  "tests",
  "lint",
  "http_probe",
  "file_exists",
  "json_valid",
  "schema",
  "sql",
  "custom_command",
] as const;
export type CheckKind = (typeof CHECK_KIND_LIST)[number];
/** Frozen at runtime: `as const` types the tuple but does NOT freeze the array. */
export const CHECK_KINDS: readonly CheckKind[] = Object.freeze(CHECK_KIND_LIST);

/** Which checks need an injected dependency, and which run in-process. */
export const CHECK_KIND_INJECTION = Object.freeze({
  build: "executor",
  tests: "executor",
  lint: "executor",
  http_probe: "prober",
  file_exists: "in-process",
  json_valid: "in-process",
  schema: "in-process",
  sql: "optional sql runner",
  custom_command: "executor",
} as Readonly<Record<CheckKind, string>>);

export const VERDICTS = ["PASS", "FAIL", "UNCERTAIN"] as const;
export type VerificationVerdict = (typeof VERDICTS)[number];

export function isVerdict(value: unknown): value is VerificationVerdict {
  return typeof value === "string" && (VERDICTS as readonly string[]).includes(value);
}

/** Per-check outcome. Same three values, so a check can abstain like a verdict. */
export type CheckOutcome = "pass" | "fail" | "uncertain";

/** What an injected executor returned. Coerced defensively; never trusted raw. */
export interface ExecutorResult {
  readonly exit_code?: unknown;
  readonly stdout?: unknown;
  readonly stderr?: unknown;
}

/** What an injected HTTP prober returned. */
export interface HttpProbeOutcome {
  readonly status?: unknown;
  readonly body?: unknown;
  readonly error?: unknown;
}

/** What an injected SQL runner returned. */
export interface SqlRunOutcome {
  readonly ok?: unknown;
  readonly error?: unknown;
}

/** One command invocation, fully described. Nothing here has been executed yet. */
export interface CommandInvocation {
  readonly check_id: string;
  readonly kind: Extract<CheckKind, "build" | "tests" | "lint" | "custom_command">;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
  readonly expect_exit_code: number;
}

/** The injected runner. THIS IS THE ONLY WAY A COMMAND EVER RUNS. */
export type CommandExecutor = (invocation: CommandInvocation) => ExecutorResult | Promise<ExecutorResult>;

export interface HttpProbeSpec {
  readonly check_id: string;
  readonly url: string;
  readonly method: string;
  readonly expect_status: number | null;
}

/** The injected HTTP prober. A socket is never opened by this module. */
export type HttpProber = (spec: HttpProbeSpec) => HttpProbeOutcome | Promise<HttpProbeOutcome>;

export interface SqlStatementSpec {
  readonly check_id: string;
  readonly sql: string;
}

/** The injected SQL runner. Absent means static analysis only, and it says so. */
export type SqlRunner = (spec: SqlStatementSpec) => SqlRunOutcome | Promise<SqlRunOutcome>;

// ---------------------------------------------------------------------------
// The check union
// ---------------------------------------------------------------------------

interface CheckBase {
  /** Stable id, echoed into every result so a failure names itself. */
  readonly id: string;
  readonly description?: string;
}

export interface CommandCheck extends CheckBase {
  readonly kind: Extract<CheckKind, "build" | "tests" | "lint" | "custom_command">;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string | null;
  /** Exit code treated as success. Default 0. */
  readonly expect_exit_code?: number;
}

export interface HttpProbeCheck extends CheckBase {
  readonly kind: "http_probe";
  readonly url: string;
  readonly method?: string;
  /** Expected status; default 200. `null` means "any status is a pass". */
  readonly expect_status?: number | null;
}

export interface FileExistsCheck extends CheckBase {
  readonly kind: "file_exists";
  readonly path: string;
  /** Default "present". `absent` is a real check with real negative evidence. */
  readonly expect?: "present" | "absent";
  /** Require a non-empty regular file rather than merely an existing path. */
  readonly require_nonempty?: boolean;
}

export interface JsonValidCheck extends CheckBase {
  readonly kind: "json_valid";
  /** Exactly one of `path` / `content` is used; `path` wins if both are given. */
  readonly path?: string;
  readonly content?: string;
}

export type JsonSchemaType = "object" | "array" | "string" | "number" | "boolean" | "null";

/**
 * The subset of JSON Schema this module actually enforces.
 *
 * Declared explicitly rather than delegating: there is no JSON-schema library in
 * this repository and SPEC §5 rule 2 keeps it that way. Unsupported keywords are
 * NOT silently accepted - `unsupportedKeys()` reports them, and the caller is
 * told the schema was not fully enforced.
 */
export interface MiniSchema {
  readonly type?: JsonSchemaType;
  readonly properties?: Readonly<Record<string, MiniSchema>>;
  readonly required?: readonly string[];
  readonly items?: MiniSchema;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly additionalProperties?: boolean;
}

/** Keywords of `MiniSchema` this implementation understands. */
export const SUPPORTED_SCHEMA_KEYWORDS: readonly string[] = Object.freeze([
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "minimum",
  "maximum",
  "additionalProperties",
]);

export interface SchemaCheck extends CheckBase {
  readonly kind: "schema";
  readonly schema: MiniSchema;
  readonly path?: string;
  readonly content?: string;
}

export interface SqlCheck extends CheckBase {
  readonly kind: "sql";
  readonly statements?: readonly string[];
  /** Optional: when absent the check is static-only and reports what it skipped. */
  readonly runner?: SqlRunner | null;
}

/** The union §11 asks for. Discriminated on `kind`. */
export type DeterministicCheck =
  | CommandCheck
  | HttpProbeCheck
  | FileExistsCheck
  | JsonValidCheck
  | SchemaCheck
  | SqlCheck;

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface CheckResult {
  readonly id: string;
  readonly kind: CheckKind | "unrecognized";
  readonly outcome: CheckOutcome;
  /** One sentence. Never empty. */
  readonly reason: string;
  /** The observable evidence behind `outcome`. Never asserted from outside. */
  readonly evidence: readonly string[];
  /** `true` when this result came from a fallback rather than a real observation. */
  readonly degraded: boolean;
}

export interface CheckReport {
  readonly results: readonly CheckResult[];
  /** Aggregated: any `fail` -> FAIL; else any `uncertain` -> UNCERTAIN; else PASS. */
  readonly verdict: VerificationVerdict;
  readonly counts: Readonly<{ pass: number; fail: number; uncertain: number }>;
  /** `true` when NO check ran. An empty pass is never reported as PASS. */
  readonly empty: boolean;
  readonly degraded: boolean;
  readonly reason: string;
}

/** §18's three-valued independence, reused rather than reinvented. */
export type { IndependenceVerdict };

export interface CriticRequest {
  /** The model result under verification, verbatim. `null` when none was given. */
  readonly result: string | null;
  /** Every deterministic check result, so the critic can read the evidence. */
  readonly checks: readonly CheckResult[];
  /** What the deterministic stage concluded, if anything. */
  readonly deterministic: VerificationVerdict;
  readonly evidence: readonly string[];
}

export interface CriticReply {
  readonly verdict: VerificationVerdict;
  readonly reason: string;
  readonly evidence?: readonly string[];
  /** The provider that answered, when the caller records one. */
  readonly provider_id?: string | null;
}

/** The optional critic model. Injected; never constructed here. */
export type CriticAdapter = (request: CriticRequest) => CriticReply | Promise<CriticReply>;

export type VerifyRequest = {
  readonly checks?: readonly DeterministicCheck[] | null;
  /** The model result being verified. Passed to the critic verbatim. */
  readonly result?: string | null;
  readonly executor?: CommandExecutor | null;
  readonly prober?: HttpProber | null;
  readonly sqlRunner?: SqlRunner | null;
  readonly critic?: CriticAdapter | null;
  /** Recorded producer id, used to judge critic independence. */
  readonly producedBy?: string | null;
  /** Recorded critic provider id, when the caller knows it. */
  readonly criticProviderId?: string | null;
  /**
   * When to consult the critic. `auto` (default) means: only when the
   * deterministic stage could not decide (no checks, or UNCERTAIN). `always`
   * also runs it on top of a deterministic PASS. `never` never runs it.
   *
   * A deterministic FAIL is NOT overridable under any setting: a critic may not
   * turn a measured failure into a pass. That would make the critic the whole
   * pipeline.
   */
  readonly critic_when?: "auto" | "always" | "never";
};

export interface VerifyReport {
  readonly verdict: VerificationVerdict;
  readonly deterministic: CheckReport;
  readonly critic: {
    readonly used: boolean;
    readonly verdict: VerificationVerdict | null;
    readonly reason: string;
    readonly independence: IndependenceVerdict;
    /** The provider that answered the critic, when recorded. */
    readonly provider_id: string | null;
  };
  /** Flattened evidence from both stages, for §11's "send failure evidence back". */
  readonly evidence: readonly string[];
  readonly degraded: boolean;
  readonly notes: readonly string[];
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// Small shared helpers (total, no throwing reads of foreign objects)
// ---------------------------------------------------------------------------

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return s === "" ? null : s;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function textOf(value: unknown, limit = 400): string {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value ?? null);
  } catch {
    s = "";
  }
  if (s === undefined) s = "";
  return s.length > limit ? `${s.slice(0, limit)}…(truncated)` : s;
}

function isCommandKind(kind: CheckKind): kind is CommandCheck["kind"] {
  return kind === "build" || kind === "tests" || kind === "lint" || kind === "custom_command";
}

function checkIdOf(check: unknown, fallback: string): string {
  try {
    const raw = check === null || typeof check !== "object" ? null : (check as Record<string, unknown>).id;
    return trimmedOrNull(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function kindOf(check: unknown): CheckKind | null {
  try {
    const raw = check === null || typeof check !== "object" ? null : (check as Record<string, unknown>).kind;
    return typeof raw === "string" && (CHECK_KINDS as readonly string[]).includes(raw) ? (raw as CheckKind) : null;
  } catch {
    return null;
  }
}

function uncertainResult(id: string, kind: CheckKind | "unrecognized", reason: string, evidence: readonly string[] = []): CheckResult {
  return Object.freeze({ id, kind, outcome: "uncertain", reason, evidence: Object.freeze([...evidence]), degraded: true });
}

// ---------------------------------------------------------------------------
// Executor-backed checks
// ---------------------------------------------------------------------------

async function runCommandCheck(check: CommandCheck, executor: CommandExecutor | null | undefined): Promise<CheckResult> {
  const id = checkIdOf(check, check.kind);
  const command = trimmedOrNull(check.command);
  if (command === null) {
    return Object.freeze({
      id,
      kind: check.kind,
      outcome: "fail",
      reason: `check ${id} (${check.kind}) declares no command; there is nothing to run`,
      evidence: [],
      degraded: false,
    });
  }
  if (executor === null || executor === undefined || typeof executor !== "function") {
    // §23 with a stated reason: the check needs a runner nobody supplied. This is
    // UNCERTAIN, not FAIL - we did not observe a failure, we observed nothing.
    return uncertainResult(
      id,
      check.kind,
      `check ${id} (${check.kind}) needs a CommandExecutor and none was injected; the check did not run`,
      [`command that was not run: ${command} ${(check.args ?? []).join(" ")}`.trim()],
    );
  }
  const args = Array.isArray(check.args) ? (check.args as readonly unknown[]).map((a) => String(a)) : [];
  const expect = finiteOrNull(check.expect_exit_code) ?? 0;
  const invocation: CommandInvocation = Object.freeze({
    check_id: id,
    kind: check.kind,
    command,
    args: Object.freeze(args),
    cwd: trimmedOrNull(check.cwd),
    expect_exit_code: expect,
  });
  let raw: ExecutorResult;
  try {
    raw = await executor(invocation);
  } catch (error) {
    return uncertainResult(
      id,
      check.kind,
      `the injected executor threw for check ${id} (${check.kind}); the check could not conclude`,
      [`executor error: ${textOf(String(error))}`],
    );
  }
  if (raw === null || typeof raw !== "object") {
    return uncertainResult(
      id,
      check.kind,
      `the injected executor returned ${raw === null ? "null" : typeof raw} for check ${id}; the exit code is unknown`,
    );
  }
  const exit = finiteOrNull(raw.exit_code);
  if (exit === null) {
    return uncertainResult(
      id,
      check.kind,
      `the injected executor returned no usable exit_code for check ${id}`,
      [`stdout: ${textOf(raw.stdout, 120)}`, `stderr: ${textOf(raw.stderr, 120)}`],
    );
  }
  const evidence = [
    `command: ${command}${args.length > 0 ? ` ${args.join(" ")}` : ""}`,
    `exit_code: ${exit} (expected ${expect})`,
    `stdout: ${textOf(raw.stdout, 200)}`,
    `stderr: ${textOf(raw.stderr, 200)}`,
  ];
  const outcome: CheckOutcome = exit === expect ? "pass" : "fail";
  return Object.freeze({
    id,
    kind: check.kind,
    outcome,
    reason:
      outcome === "pass"
        ? `check ${id} (${check.kind}) exited ${exit}, which is the expected exit code`
        : `check ${id} (${check.kind}) exited ${exit}, not the expected ${expect}`,
    evidence: Object.freeze(evidence),
    degraded: false,
  });
}

// ---------------------------------------------------------------------------
// Prober-backed check
// ---------------------------------------------------------------------------

async function runHttpProbeCheck(check: HttpProbeCheck, prober: HttpProber | null | undefined): Promise<CheckResult> {
  const id = checkIdOf(check, "http_probe");
  const url = trimmedOrNull(check.url);
  if (url === null) {
    return Object.freeze({
      id,
      kind: "http_probe",
      outcome: "fail",
      reason: `check ${id} (http_probe) declares no url; there is nothing to probe`,
      evidence: [],
      degraded: false,
    });
  }
  if (prober === null || prober === undefined || typeof prober !== "function") {
    return uncertainResult(
      id,
      "http_probe",
      `check ${id} (http_probe) needs an injected HttpProber and none was supplied; no socket was opened`,
      [`url that was not probed: ${url}`],
    );
  }
  // `expect_status: null` means "any status is a pass" and is DELIBERATELY
  // different from omitting the field, which defaults to 200. Collapsing the two
  // would make an explicit "I accept anything" read as a demand for 200.
  const rawExpect = check.expect_status;
  const expectStatus = rawExpect === null ? null : (finiteOrNull(rawExpect) ?? 200);
  const spec: HttpProbeSpec = Object.freeze({
    check_id: id,
    url,
    method: (trimmedOrNull(check.method) ?? "GET").toUpperCase(),
    expect_status: expectStatus,
  });
  let raw: HttpProbeOutcome;
  try {
    raw = await prober(spec);
  } catch (error) {
    return uncertainResult(id, "http_probe", `the injected prober threw for check ${id}; the probe could not conclude`, [
      `prober error: ${textOf(String(error))}`,
    ]);
  }
  if (raw === null || typeof raw !== "object") {
    return uncertainResult(id, "http_probe", `the injected prober returned ${raw === null ? "null" : typeof raw} for check ${id}`);
  }
  const status = finiteOrNull(raw.status);
  if (status === null) {
    return uncertainResult(id, "http_probe", `the injected prober returned no usable status for check ${id}`, [
      `error: ${textOf(raw.error, 200)}`,
      `body: ${textOf(raw.body, 120)}`,
    ]);
  }
  const evidence = [`probe: ${spec.method} ${url}`, `status: ${status}`, `expected: ${spec.expect_status === null ? "any" : spec.expect_status}`];
  const outcome: CheckOutcome = spec.expect_status === null ? "pass" : status === spec.expect_status ? "pass" : "fail";
  return Object.freeze({
    id,
    kind: "http_probe",
    outcome,
    reason:
      outcome === "pass"
        ? `check ${id} (http_probe) saw status ${status}${spec.expect_status === null ? " (any status accepted)" : ""}`
        : `check ${id} (http_probe) saw status ${status}, not the expected ${spec.expect_status}`,
    evidence: Object.freeze(evidence),
    degraded: false,
  });
}

// ---------------------------------------------------------------------------
// In-process checks: file_exists, json_valid, schema, sql
// ---------------------------------------------------------------------------

interface PathProbe {
  readonly kind: "file" | "directory" | "other" | "missing";
  readonly size: number | null;
}

/**
 * `statSync` behind a try/catch, imported lazily through a helper so a failure
 * can never escape as an exception (SPEC §23).
 */
function statPath(path: string): PathProbe {
  try {
    // The call is guarded: a path can throw (invalid characters, over-long name
    // on Windows), which is exactly the input a caller supplies by accident.
    const statSync = fs.statSync;
    const st = statSync(path);
    if (st.isFile()) return { kind: "file", size: st.size };
    if (st.isDirectory()) return { kind: "directory", size: null };
    return { kind: "other", size: null };
  } catch {
    return { kind: "missing", size: null };
  }
}

function readTextFile(path: string): { ok: boolean; text: string | null; error: string } {
  try {
    return { ok: true, text: fs.readFileSync(path, "utf8"), error: "" };
  } catch (error) {
    return { ok: false, text: null, error: textOf(String(error), 200) };
  }
}

function runFileExistsCheck(check: FileExistsCheck): CheckResult {
  const id = checkIdOf(check, "file_exists");
  const path = trimmedOrNull(check.path);
  if (path === null) {
    return Object.freeze({
      id,
      kind: "file_exists",
      outcome: "fail",
      reason: `check ${id} (file_exists) declares no path`,
      evidence: [],
      degraded: false,
    });
  }
  const probe = statPath(path);
  const evidence = [`path: ${path}`, `stat: ${probe.kind}${probe.size === null ? "" : ` (${probe.size} bytes)`}`];
  const expect = check.expect === "absent" ? "absent" : "present";
  if (expect === "absent") {
    const pass = probe.kind === "missing";
    return Object.freeze({
      id,
      kind: "file_exists",
      outcome: pass ? "pass" : "fail",
      reason: pass ? `check ${id} (file_exists) found the path absent, as required` : `check ${id} (file_exists) found ${probe.kind} at the path but required it to be absent`,
      evidence: Object.freeze(evidence),
      degraded: false,
    });
  }
  if (probe.kind === "missing") {
    return Object.freeze({
      id,
      kind: "file_exists",
      outcome: "fail",
      reason: `check ${id} (file_exists) found nothing at ${path}`,
      evidence: Object.freeze(evidence),
      degraded: false,
    });
  }
  if (check.require_nonempty === true) {
    const size = probe.size;
    if (size === null) {
      return uncertainResult(id, "file_exists", `check ${id} required a non-empty file but ${path} is a ${probe.kind}, not a file`, evidence);
    }
    if (size === 0) {
      return Object.freeze({
        id,
        kind: "file_exists",
        outcome: "fail",
        reason: `check ${id} (file_exists) required a non-empty file but ${path} is 0 bytes`,
        evidence: Object.freeze(evidence),
        degraded: false,
      });
    }
  }
  return Object.freeze({
    id,
    kind: "file_exists",
    outcome: "pass",
    reason: `check ${id} (file_exists) found ${probe.kind} at ${path}`,
    evidence: Object.freeze(evidence),
    degraded: false,
  });
}

function parseJsonText(text: string): { ok: boolean; value: unknown; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown, error: "" };
  } catch (error) {
    return { ok: false, value: null, error: textOf(String(error), 200) };
  }
}

/** Read the payload of a json_valid / schema check: `path` wins, else `content`. */
function readCheckPayload(
  path: string | undefined,
  content: string | undefined,
  id: string,
  kind: "json_valid" | "schema",
): { ok: true; text: string; origin: string } | { ok: false; result: CheckResult } {
  const p = trimmedOrNull(path);
  if (p !== null) {
    const read = readTextFile(p);
    if (!read.ok || read.text === null) {
      return {
        ok: false,
        result: Object.freeze({
          id,
          kind,
          outcome: "fail",
          reason: `check ${id} (${kind}) could not read ${p}`,
          evidence: Object.freeze([`read error: ${read.error}`]),
          degraded: false,
        }),
      };
    }
    return { ok: true, text: read.text, origin: p };
  }
  const inline = typeof content === "string" ? content : null;
  if (inline === null) {
    return {
      ok: false,
      result: Object.freeze({
        id,
        kind,
        outcome: "fail",
        reason: `check ${id} (${kind}) supplies neither a path nor inline content`,
        evidence: [],
        degraded: false,
      }),
    };
  }
  return { ok: true, text: inline, origin: `inline content (${inline.length} chars)` };
}

function runJsonValidCheck(check: JsonValidCheck): CheckResult {
  const id = checkIdOf(check, "json_valid");
  const payload = readCheckPayload(check.path, check.content, id, "json_valid");
  if (!payload.ok) return payload.result;
  const parsed = parseJsonText(payload.text);
  if (!parsed.ok) {
    return Object.freeze({
      id,
      kind: "json_valid",
      outcome: "fail",
      reason: `check ${id} (json_valid) found invalid JSON in ${payload.origin}`,
      evidence: Object.freeze([`parse error: ${parsed.error}`]),
      degraded: false,
    });
  }
  return Object.freeze({
    id,
    kind: "json_valid",
    outcome: "pass",
    reason: `check ${id} (json_valid) parsed ${payload.origin} into ${Array.isArray(parsed.value) ? "an array" : typeof parsed.value}`,
    evidence: Object.freeze([`origin: ${payload.origin}`]),
    degraded: false,
  });
}

/** Which schema keywords the caller used that this module does not enforce. */
export function unsupportedKeys(schema: MiniSchema): readonly string[] {
  const out: string[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 20 || node === null || typeof node !== "object" || Array.isArray(node)) return;
    for (const key of Object.keys(node as Record<string, unknown>)) {
      if ((SUPPORTED_SCHEMA_KEYWORDS as readonly string[]).includes(key)) {
        const value = (node as Record<string, unknown>)[key];
        if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
          for (const inner of Object.values(value as Record<string, unknown>)) visit(inner, depth + 1);
        } else if (key === "items") {
          visit(value, depth + 1);
        }
      } else {
        out.push(key);
      }
    }
  };
  visit(schema, 0);
  return Object.freeze([...new Set(out)]);
}

function typeOf(value: unknown): JsonSchemaType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "number") return "number";
  if (t === "boolean") return "boolean";
  if (t === "string") return "string";
  return "object";
}

function typeMatches(expected: JsonSchemaType, value: unknown): boolean {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number";
  return expected === actual;
}

/** Enforce the declared `MiniSchema` subset. Returns violation strings. */
export function validateAgainstSchema(value: unknown, schema: MiniSchema, path = "$"): readonly string[] {
  const out: string[] = [];
  const visit = (node: unknown, sch: MiniSchema | undefined, at: string, depth: number): void => {
    if (depth > 20) return;
    if (sch === undefined || sch === null || typeof sch !== "object") return;
    if (typeof sch.type === "string" && !typeMatches(sch.type, node)) {
      out.push(`${at}: expected type ${sch.type}, found ${typeOf(node)}`);
      return;
    }
    if (Array.isArray(sch.enum) && !sch.enum.some((allowed) => allowed === node)) {
      out.push(`${at}: ${JSON.stringify(node)} is not one of ${JSON.stringify(sch.enum)}`);
    }
    if (typeof node === "number") {
      if (typeof sch.minimum === "number" && node < sch.minimum) out.push(`${at}: ${node} < minimum ${sch.minimum}`);
      if (typeof sch.maximum === "number" && node > sch.maximum) out.push(`${at}: ${node} > maximum ${sch.maximum}`);
    }
    if (Array.isArray(node)) {
      if (sch.items !== undefined) {
        for (let i = 0; i < node.length; i += 1) visit(node[i], sch.items, `${at}[${i}]`, depth + 1);
      }
      return;
    }
    if (node !== null && typeof node === "object") {
      const record = node as Record<string, unknown>;
      if (Array.isArray(sch.required)) {
        for (const key of sch.required) {
          if (!Object.prototype.hasOwnProperty.call(record, key)) out.push(`${at}: missing required property ${JSON.stringify(key)}`);
        }
      }
      const props = sch.properties;
      if (props !== null && props !== undefined && typeof props === "object") {
        for (const key of Object.keys(props)) {
          if (Object.prototype.hasOwnProperty.call(record, key)) visit(record[key], props[key], `${at}.${key}`, depth + 1);
        }
      }
      if (sch.additionalProperties === false) {
        const allowed = new Set(props === null || props === undefined ? [] : Object.keys(props));
        for (const key of Object.keys(record)) {
          if (!allowed.has(key)) out.push(`${at}: additional property ${JSON.stringify(key)} is not allowed`);
        }
      }
    }
  };
  visit(value, schema, path, 0);
  return Object.freeze(out);
}

function runSchemaCheck(check: SchemaCheck): CheckResult {
  const id = checkIdOf(check, "schema");
  const payload = readCheckPayload(check.path, check.content, id, "schema");
  if (!payload.ok) return payload.result;
  const parsed = parseJsonText(payload.text);
  if (!parsed.ok) {
    return Object.freeze({
      id,
      kind: "schema",
      outcome: "fail",
      reason: `check ${id} (schema) could not parse ${payload.origin} as JSON`,
      evidence: Object.freeze([`parse error: ${parsed.error}`]),
      degraded: false,
    });
  }
  const unsupported = check.schema === null || typeof check.schema !== "object" ? ["<schema is not an object>"] : unsupportedKeys(check.schema);
  const violations = validateAgainstSchema(parsed.value, check.schema as MiniSchema);
  const evidence = [`origin: ${payload.origin}`, ...violations.map((v) => `violation: ${v}`)];
  if (unsupported.length > 0) {
    evidence.push(`not enforced (outside MiniSchema): ${unsupported.join(", ")}`);
  }
  if (violations.length > 0) {
    return Object.freeze({
      id,
      kind: "schema",
      outcome: "fail",
      reason: `check ${id} (schema) found ${violations.length} violation(s) in ${payload.origin}`,
      evidence: Object.freeze(evidence),
      degraded: false,
    });
  }
  return Object.freeze({
    id,
    kind: "schema",
    outcome: "pass",
    reason:
      unsupported.length > 0
        ? `check ${id} (schema) found no violation, but ${unsupported.length} schema keyword(s) were not enforced`
        : `check ${id} (schema) found no violation in ${payload.origin}`,
    evidence: Object.freeze(evidence),
    // Partial enforcement is a degradation of THIS check, not of the run: it says
    // "we did not enforce everything you asked for", which the caller must see.
    degraded: unsupported.length > 0,
  });
}

/** Static SQL checks: the ones a parser-free host CAN make honestly. */
export function staticSqlViolations(sql: string): readonly string[] {
  const out: string[] = [];
  const trimmed = sql.trim();
  if (trimmed === "") {
    out.push("statement is empty");
    return Object.freeze(out);
  }
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : "";
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (depth < 0) {
      out.push(`unbalanced ')' at offset ${i}`);
      depth = 0;
    }
  }
  if (depth !== 0) out.push(`unbalanced parentheses: ${depth > 0 ? `${depth} unclosed '('` : `${-depth} extra ')'`}`);
  if (inSingle) out.push("unterminated string literal (single quote)");
  if (inDouble) out.push("unterminated identifier (double quote)");
  if (inBlockComment) out.push("unterminated block comment");
  return Object.freeze(out);
}

async function runSqlCheck(
  check: SqlCheck,
  fallbackRunner: SqlRunner | null | undefined,
): Promise<CheckResult> {
  const id = checkIdOf(check, "sql");
  const statements = Array.isArray(check.statements) ? (check.statements as readonly unknown[]) : [];
  const cleaned = statements.map((s) => (typeof s === "string" ? s : "")).filter((s) => s.trim() !== "");
  if (cleaned.length === 0) {
    return Object.freeze({
      id,
      kind: "sql",
      outcome: "fail",
      reason: `check ${id} (sql) declares no statements`,
      evidence: [],
      degraded: false,
    });
  }
  const evidence: string[] = [];
  const staticFailures: string[] = [];
  for (const sql of cleaned) {
    const violations = staticSqlViolations(sql);
    evidence.push(`statement: ${textOf(sql, 120)}`);
    for (const v of violations) staticFailures.push(`${textOf(sql, 60)}: ${v}`);
  }
  if (staticFailures.length > 0) {
    return Object.freeze({
      id,
      kind: "sql",
      outcome: "fail",
      reason: `check ${id} (sql) found ${staticFailures.length} static violation(s)`,
      evidence: Object.freeze([...evidence, ...staticFailures.map((v) => `violation: ${v}`)]),
      degraded: false,
    });
  }
  const runner = typeof check.runner === "function" ? check.runner : fallbackRunner;
  if (runner === null || runner === undefined || typeof runner !== "function") {
    return Object.freeze({
      id,
      kind: "sql",
      outcome: "uncertain",
      reason: `check ${id} (sql) passed ${cleaned.length} static check(s) but no SqlRunner was injected, so no statement was executed`,
      evidence: Object.freeze([...evidence, "execution skipped: no SqlRunner injected"]),
      degraded: true,
    });
  }
  for (const sql of cleaned) {
    const spec: SqlStatementSpec = Object.freeze({ check_id: id, sql });
    let raw: SqlRunOutcome;
    try {
      raw = await runner(spec);
    } catch (error) {
      return uncertainResult(id, "sql", `the injected SQL runner threw for check ${id}`, [
        ...evidence,
        `runner error: ${textOf(String(error), 200)}`,
      ]);
    }
    if (raw === null || typeof raw !== "object" || raw.ok !== true) {
      const why = raw === null || typeof raw !== "object" ? "returned nothing usable" : `reported ok=${JSON.stringify(raw.ok)}`;
      return Object.freeze({
        id,
        kind: "sql",
        outcome: "fail",
        reason: `check ${id} (sql): the injected runner ${why} for ${textOf(sql, 60)}`,
        evidence: Object.freeze([...evidence, `runner: ${textOf(raw === null || typeof raw !== "object" ? "" : raw.error, 200)}`]),
        degraded: false,
      });
    }
    evidence.push(`executed ok: ${textOf(sql, 80)}`);
  }
  return Object.freeze({
    id,
    kind: "sql",
    outcome: "pass",
    reason: `check ${id} (sql) passed ${cleaned.length} static check(s) and ${cleaned.length} execution(s)`,
    evidence: Object.freeze(evidence),
    degraded: false,
  });
}

// ---------------------------------------------------------------------------
// §11 runDeterministicChecks
// ---------------------------------------------------------------------------

async function runOne(
  check: DeterministicCheck,
  deps: { executor: CommandExecutor | null; prober: HttpProber | null; sqlRunner: SqlRunner | null },
): Promise<CheckResult> {
  const kind = kindOf(check);
  const id = checkIdOf(check, "unnamed-check");
  if (kind === null) {
    return uncertainResult(
      id,
      "unrecognized",
      `check ${id} has kind ${JSON.stringify(
        check === null || typeof check !== "object" ? check : (check as Record<string, unknown>).kind,
      )}, which is not one of the nine §11 kinds; the check did not run`,
    );
  }
  switch (kind) {
    case "build":
    case "tests":
    case "lint":
    case "custom_command":
      return runCommandCheck(check as CommandCheck, deps.executor);
    case "http_probe":
      return runHttpProbeCheck(check as HttpProbeCheck, deps.prober);
    case "file_exists":
      return runFileExistsCheck(check as FileExistsCheck);
    case "json_valid":
      return runJsonValidCheck(check as JsonValidCheck);
    case "schema":
      return runSchemaCheck(check as SchemaCheck);
    case "sql":
      return runSqlCheck(check as SqlCheck, deps.sqlRunner);
    default:
      return uncertainResult(id, kind, `check kind ${kind} has no implementation; the check did not run`);
  }
}

/**
 * Run every check and aggregate.
 *
 * Aggregation, stated once so a reader does not have to infer it:
 *
 *   any `fail`      -> FAIL
 *   else any `uncertain` -> UNCERTAIN
 *   else (≥1 check) -> PASS
 *   zero checks     -> UNCERTAIN, because an empty pass is not a pass.
 *
 * A FAIL outranks an UNCERTAIN: if one check measured a failure and another could
 * not conclude, the measurement is the more useful answer.
 */
export async function runDeterministicChecks(
  checks: readonly DeterministicCheck[] | null | undefined,
  deps: {
    readonly executor?: CommandExecutor | null;
    readonly prober?: HttpProber | null;
    readonly sqlRunner?: SqlRunner | null;
  } = {},
): Promise<CheckReport> {
  const executor = typeof deps.executor === "function" ? deps.executor : null;
  const prober = typeof deps.prober === "function" ? deps.prober : null;
  const sqlRunner = typeof deps.sqlRunner === "function" ? deps.sqlRunner : null;
  const list = Array.isArray(checks) ? (checks as readonly unknown[]) : [];
  const results: CheckResult[] = [];
  for (const entry of list) {
    results.push(await runOne(entry as DeterministicCheck, { executor, prober, sqlRunner }));
  }
  const pass = results.filter((r) => r.outcome === "pass").length;
  const fail = results.filter((r) => r.outcome === "fail").length;
  const uncertain = results.filter((r) => r.outcome === "uncertain").length;
  const empty = results.length === 0;
  const verdict: VerificationVerdict = empty ? "UNCERTAIN" : fail > 0 ? "FAIL" : uncertain > 0 ? "UNCERTAIN" : "PASS";
  const reason = empty
    ? "no deterministic checks were supplied; an empty check set cannot produce a PASS"
    : fail > 0
      ? `${fail} of ${results.length} check(s) failed`
      : uncertain > 0
        ? `${uncertain} of ${results.length} check(s) could not conclude and none failed`
        : `all ${results.length} check(s) passed`;
  return Object.freeze({
    results: Object.freeze(results),
    verdict,
    counts: Object.freeze({ pass, fail, uncertain }),
    empty,
    degraded: uncertain > 0 || results.some((r) => r.degraded),
    reason,
  });
}

// ---------------------------------------------------------------------------
// §11 verify: result -> deterministic verifier -> optional critic -> verdict
// ---------------------------------------------------------------------------

function normalizeCriticReply(raw: unknown): { ok: true; reply: CriticReply } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== "object") {
    return { ok: false, reason: `critic returned ${raw === null ? "null" : typeof raw}, not a verdict` };
  }
  const record = raw as Record<string, unknown>;
  const verdict = record.verdict;
  if (!isVerdict(verdict)) {
    return { ok: false, reason: `critic verdict is ${JSON.stringify(verdict)}, which is not PASS/FAIL/UNCERTAIN` };
  }
  const evidence = Array.isArray(record.evidence) ? (record.evidence as readonly unknown[]).map((e) => String(e)) : [];
  const providerId = trimmedOrNull(record.provider_id);
  return {
    ok: true,
    reply: Object.freeze({
      verdict,
      reason: trimmedOrNull(record.reason) ?? "critic gave no reason",
      evidence: Object.freeze(evidence),
      provider_id: providerId,
    }),
  };
}

/**
 * §11 VERIFY.
 *
 * Pipeline, and the three honest exits:
 *
 *   1. deterministic checks -> PASS / FAIL / UNCERTAIN
 *   2. if (and only if) the deterministic stage did not decide, or the caller set
 *      `critic_when: "always"`, consult the critic
 *   3. a deterministic FAIL is FINAL here: a critic cannot overturn a measured
 *      failure, so a compromised critic cannot manufacture a PASS
 *
 * Critic-less degradations, all of which end at UNCERTAIN and never at PASS:
 *   - no checks and no critic            -> UNCERTAIN
 *   - no checks and the critic throws     -> UNCERTAIN
 *   - no checks and the critic is missing -> UNCERTAIN
 *   - checks UNCERTAIN, no critic         -> UNCERTAIN
 */
export async function verify(request: VerifyRequest | null | undefined): Promise<VerifyReport> {
  const notes: string[] = [];
  const checks = Array.isArray(request?.checks) ? request.checks : null;
  if (checks === null) {
    notes.push("no deterministic checks were supplied");
  }
  const deterministic = await runDeterministicChecks(checks, {
    executor: request?.executor ?? null,
    prober: request?.prober ?? null,
    sqlRunner: request?.sqlRunner ?? null,
  });
  if (deterministic.degraded) {
    notes.push(`deterministic stage degraded: ${deterministic.reason}`);
  }

  const when = request?.critic_when === "always" || request?.critic_when === "never" ? request.critic_when : "auto";
  const criticAvailable = typeof request?.critic === "function";
  const producedBy = trimmedOrNull(request?.producedBy);
  const criticProviderId = trimmedOrNull(request?.criticProviderId);

  // Independence, judged BEFORE the critic is consulted, in §18's three values.
  let independence: IndependenceVerdict = "not-required";
  if (criticAvailable) {
    if (criticProviderId === null) {
      independence = "unavailable";
      notes.push("critic provider id was not recorded, so critic independence cannot be demonstrated");
    } else if (producedBy !== null && criticProviderId === producedBy) {
      independence = "unavailable";
      notes.push(`critic provider ${criticProviderId} IS the recorded producer; independence is not demonstrated`);
    } else {
      independence = producedBy === null ? "unavailable" : "independent";
      if (producedBy === null) {
        notes.push("no producer was recorded, so there is nothing for the critic to be independent of");
      }
    }
  } else if (when === "auto" && deterministic.verdict === "UNCERTAIN") {
    independence = "unavailable";
    notes.push("a critic was required to break the tie and no critic adapter is available");
  }

  const needsCritic =
    when === "always" || (when === "auto" && deterministic.verdict === "UNCERTAIN" && deterministic.empty);

  let criticVerdict: VerificationVerdict | null = null;
  let criticReason: string;
  let criticDegraded = false;

  if (when === "never") {
    criticReason = "critic suppressed by caller (critic_when = never)";
  } else if (!needsCritic) {
    criticReason =
      deterministic.verdict === "FAIL"
        ? "critic not consulted: a measured deterministic FAIL is final"
        : "critic not required: the deterministic stage decided";
  } else if (!criticAvailable) {
    criticReason = "critic required but no critic adapter was injected; degrading to UNCERTAIN";
    criticDegraded = true;
  } else {
    const criticRequest: CriticRequest = Object.freeze({
      result: typeof request?.result === "string" ? request.result : null,
      checks: deterministic.results,
      deterministic: deterministic.verdict,
      evidence: Object.freeze(deterministic.results.flatMap((r) => r.evidence)),
    });
    let raw: unknown;
    try {
      raw = await (request.critic as CriticAdapter)(criticRequest);
    } catch (error) {
      criticReason = `critic threw (${textOf(String(error), 160)}); degrading to UNCERTAIN`;
      criticDegraded = true;
      notes.push(`critic error: ${textOf(String(error), 160)}`);
    }
    if (raw !== undefined) {
      const normalized = normalizeCriticReply(raw);
      if (normalized.ok) {
        criticVerdict = normalized.reply.verdict;
        criticReason = normalized.reply.reason;
        if (normalized.reply.evidence.length > 0) {
          for (const e of normalized.reply.evidence) notes.push(`critic evidence: ${e}`);
        }
      } else if (!criticDegraded) {
        criticReason = `critic reply unusable: ${normalized.reason}; degrading to UNCERTAIN`;
        criticDegraded = true;
      }
    }
  }
  if (criticReason === undefined) criticReason = "critic stage not entered";

  let verdict: VerificationVerdict;
  if (deterministic.verdict === "FAIL") {
    verdict = "FAIL";
  } else if (deterministic.verdict === "PASS") {
    // A critic consulted on top of a deterministic PASS may only keep or lower
    // it, never raise it above PASS.
    verdict = criticVerdict === "FAIL" ? "FAIL" : "PASS";
    if (criticVerdict === "UNCERTAIN") {
      notes.push("critic returned UNCERTAIN on top of a deterministic PASS; the deterministic evidence stands");
    }
  } else {
    // deterministic is UNCERTAIN here (either empty or checks that could not
    // conclude). The critic may resolve it; anything else leaves it UNCERTAIN.
    verdict = criticVerdict === "PASS" || criticVerdict === "FAIL" ? criticVerdict : "UNCERTAIN";
  }

  const evidence = Object.freeze([
    ...deterministic.results.flatMap((r) => [...r.evidence.map((e) => `${r.id}/${r.kind}: ${e}`), `${r.id}/${r.kind}: ${r.reason}`]),
    `critic: ${criticReason}`,
  ]);

  const degraded = deterministic.degraded || criticDegraded || independence === "unavailable";
  const reason =
    `${verdict}: deterministic stage said ${deterministic.verdict} (${deterministic.reason}); ` +
    `${criticVerdict === null ? "no critic verdict" : `critic said ${criticVerdict}`}; ` +
    `critic independence ${independence}`;

  return Object.freeze({
    verdict,
    deterministic,
    critic: Object.freeze({
      used: criticVerdict !== null,
      verdict: criticVerdict,
      reason: criticReason,
      independence,
      provider_id: criticProviderId,
    }),
    evidence,
    degraded,
    notes: Object.freeze(notes),
    reason,
  });
}

// ---------------------------------------------------------------------------
// §11 RetryPolicy / retry
// ---------------------------------------------------------------------------

/** Injected clock. Every millisecond in this module comes from here. */
export interface RetryClock {
  now(): number;
}

export interface RetryPolicy {
  /** Total attempts allowed, INCLUDING the first. Must be ≥ 0. */
  readonly max_attempts: number;
  /**
   * Cap on accumulated attempt cost. Must be ≥ 0.
   *
   * HONEST LIMITATION, because a caller must not read this as a hard ceiling on
   * spend: an attempt's cost is only known AFTER it has run, so the check happens
   * before each attempt STARTS. An attempt that begins under the cap may push the
   * total over it, and the realized `total_cost` is reported as measured rather
   * than trimmed. A per-attempt cost ESTIMATE supplied by the caller would close
   * this; nothing here invents one, because inventing a price would be a claim
   * about a model this repository cannot call.
   */
  readonly max_cost: number;
  /** Cap on elapsed milliseconds, measured on the injected clock. Must be ≥ 0. */
  readonly max_time: number;
  readonly clock?: RetryClock | null;
}

/** What one attempt reports back. */
export interface AttemptOutcome {
  readonly verdict: VerificationVerdict;
  /** What the model would be told. Usually the §11 "failure evidence". */
  readonly evidence?: readonly string[];
  /** Cost of this attempt; absent means 0. */
  readonly cost?: number;
  /** Extra machine-readable facts the caller wants surfaced. */
  readonly detail?: readonly string[];
}

export type RetryStopReason =
  | "passed"
  | "uncertain"
  | "attempt-threw"
  | "max_attempts"
  | "max_cost"
  | "max_time";

export interface AttemptRecord {
  readonly attempt: number;
  readonly verdict: VerificationVerdict;
  readonly cost: number;
  readonly elapsed_ms: number;
  readonly evidence: readonly string[];
  /** The message §11 sends back to the model: this attempt's failure evidence. */
  readonly feedback: readonly string[];
  readonly error: string | null;
}

export interface RetryResult {
  /** The verdict of the LAST attempt, or UNCERTAIN when no attempt ran. */
  readonly final: VerificationVerdict;
  readonly attempts: number;
  /** ALWAYS set. A stop is reported, never silent. */
  readonly stopped_because: RetryStopReason;
  readonly total_cost: number;
  readonly elapsed_ms: number;
  /** One entry per attempt, in order, so a run is reproducible. */
  readonly history: readonly AttemptRecord[];
  /** Accumulated FAIL evidence - what to send back to the model. */
  readonly feedback: readonly string[];
  readonly degraded: boolean;
  readonly reason: string;
}

/**
 * A bound, or 0 when the value is not a usable bound.
 *
 * The fallback is 0 and NOT `Infinity`, and that is the whole §25 guarantee: a
 * missing, negative, NaN or non-numeric bound must stop the loop immediately, not
 * remove it. `Infinity` here would turn a typo in a config file into an unbounded
 * retry loop, which is the one outcome the brief forbids.
 */
function boundOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * §11 RETRY. Bounded, and the bound is always reported.
 *
 * Loop invariant, which is the whole §25 requirement: every iteration either
 * returns or increments `attempts`. `attempts` is checked against
 * `max_attempts`, `total_cost` against `max_cost` and the elapsed clock against
 * `max_time` BEFORE each new attempt, so no configuration can produce an
 * unbounded loop - including a negative or non-numeric bound, which is clamped
 * to 0 and therefore stops immediately with a stated reason.
 *
 * `UNCERTAIN` is terminal. Retrying something we could not judge would spend
 * money to arrive at the same verdict, so the loop stops and reports why.
 *
 * The clock is injected (`policy.clock`, default `Date.now`) so a test can prove
 * the time bound without sleeping.
 */
export async function retry(
  attempt: (attemptNumber: number) => AttemptOutcome | Promise<AttemptOutcome>,
  policy: RetryPolicy,
): Promise<RetryResult> {
  const maxAttempts = Math.floor(boundOf(policy?.max_attempts));
  const maxCost = boundOf(policy?.max_cost);
  const maxTime = boundOf(policy?.max_time);
  const clock: RetryClock =
    policy?.clock !== null && policy?.clock !== undefined && typeof policy?.clock?.now === "function"
      ? (policy.clock as RetryClock)
      : { now: () => Date.now() };

  let now = 0;
  try {
    now = clock.now();
  } catch {
    now = 0;
  }
  const started = now;

  const history: AttemptRecord[] = [];
  let totalCost = 0;
  let attempts = 0;
  let last: AttemptRecord | null = null;

  const finish = (stopped: RetryStopReason, reason: string, degraded = false): RetryResult => {
    let elapsed = 0;
    try {
      elapsed = clock.now() - started;
    } catch {
      elapsed = 0;
    }
    return Object.freeze({
      final: last === null ? "UNCERTAIN" : last.verdict,
      attempts,
      stopped_because: stopped,
      total_cost: totalCost,
      elapsed_ms: elapsed,
      history: Object.freeze(history.slice()),
      feedback: Object.freeze(history.flatMap((h) => h.feedback)),
      degraded,
      reason,
    });
  };

  // Bound check happens BEFORE the first attempt too, so `max_attempts: 0` is a
  // stop, not a silent single attempt.
  if (maxAttempts < 1) {
    return finish("max_attempts", `no attempt was made: max_attempts is ${maxAttempts}`);
  }

  for (;;) {
    // Elapsed is re-read every iteration: the clock is injected and a fake one
    // advances inside `attempt`, which is exactly how a test trips this bound.
    let elapsedNow = 0;
    try {
      elapsedNow = clock.now() - started;
    } catch {
      elapsedNow = 0;
    }
    if (attempts >= maxAttempts) {
      return finish(
        "max_attempts",
        `stopped after ${attempts} attempt(s): max_attempts is ${maxAttempts}, and the last attempt did not pass`,
        true,
      );
    }
    if (totalCost >= maxCost) {
      return finish("max_cost", `stopped before attempt ${attempts + 1}: accumulated cost ${totalCost} reached max_cost ${maxCost}`, true);
    }
    if (elapsedNow >= maxTime) {
      return finish("max_time", `stopped before attempt ${attempts + 1}: ${elapsedNow}ms of the injected clock reached max_time ${maxTime}`, true);
    }

    attempts += 1;
    let elapsedAfter = 0;
    try {
      elapsedAfter = clock.now() - started;
    } catch {
      elapsedAfter = 0;
    }

    let outcome: AttemptOutcome;
    try {
      outcome = await attempt(attempts);
    } catch (error) {
      const record: AttemptRecord = Object.freeze({
        attempt: attempts,
        verdict: "UNCERTAIN",
        cost: 0,
        elapsed_ms: elapsedAfter,
        evidence: Object.freeze([]),
        feedback: Object.freeze([`attempt ${attempts} threw: ${textOf(String(error), 200)}`]),
        error: textOf(String(error), 200),
      });
      history.push(record);
      last = record;
      return finish("attempt-threw", `attempt ${attempts} threw (${record.error}); the loop stopped instead of retrying`, true);
    }

    if (outcome === null || typeof outcome !== "object" || !isVerdict(outcome.verdict)) {
      const record: AttemptRecord = Object.freeze({
        attempt: attempts,
        verdict: "UNCERTAIN",
        cost: 0,
        elapsed_ms: elapsedAfter,
        evidence: Object.freeze([]),
        feedback: Object.freeze([`attempt ${attempts} returned an unusable outcome (${JSON.stringify(outcome)})`]),
        error: "unusable attempt outcome",
      });
      history.push(record);
      last = record;
      return finish("attempt-threw", `attempt ${attempts} returned an unusable outcome; the loop stopped instead of retrying`, true);
    }

    const cost = boundOf(outcome.cost);
    totalCost += cost;
    const evidence = Array.isArray(outcome.evidence) ? (outcome.evidence as readonly unknown[]).map((e) => String(e)) : [];
    const detail = Array.isArray(outcome.detail) ? (outcome.detail as readonly unknown[]).map((e) => String(e)) : [];
    const record: AttemptRecord = Object.freeze({
      attempt: attempts,
      verdict: outcome.verdict,
      cost,
      elapsed_ms: elapsedAfter,
      evidence: Object.freeze(evidence),
      // §11: FAIL -> send THE FAILURE EVIDENCE back to the model. Only failures
      // produce feedback; a PASS or UNCERTAIN carries no corrective text.
      feedback: outcome.verdict === "FAIL" ? Object.freeze([...evidence, ...detail]) : Object.freeze([]),
      error: null,
    });
    history.push(record);
    last = record;

    if (outcome.verdict === "PASS") {
      return finish("passed", `passed on attempt ${attempts} after ${totalCost} cost unit(s) and ${record.elapsed_ms}ms`);
    }
    if (outcome.verdict === "UNCERTAIN") {
      return finish("uncertain", `attempt ${attempts} was UNCERTAIN; retrying an unjudgeable result would not change it`, true);
    }
    // FAIL falls through to the bound checks at the top of the loop.
  }
}

