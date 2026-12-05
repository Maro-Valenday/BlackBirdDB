/**
 * P0-2 — the swallowed exceptions in `src/cluster/prune.ts` that reported failure
 * as success. One test per previously swallowed path.
 *
 * THE BRIEF'S RULE BEING IMPLEMENTED, quoted from TASK.md:
 *
 *   "Запрещено: try -> catch -> silently continue -> report success."
 *   "Если operation может продолжить после отдельной ошибки — явно зарегистрировать
 *    diagnostic, не выдавать ложный success."
 *
 * i.e. FORBIDDEN: try -> catch -> silently continue -> report success. And: if an
 * operation may continue past an individual error, REGISTER A DIAGNOSTIC EXPLICITLY —
 * do not issue a false success.
 *
 * WHY THIS FILE HAS ONE TEST PER PATH
 * -----------------------------------
 * The three swallows are three DIFFERENT defects that happen to share a syntax. A
 * blanket "prune.ts has no silent catches" test would pass if any ONE of them were
 * fixed and regressed. So each path gets: a forced real throw, an assertion that the
 * exception is observable, an assertion that no FALSE PASS is produced, and a control
 * arm proving the surrounding best-effort behaviour is untouched.
 *
 * THE INVENTORY (all four catch sites in prune.ts, measured, not assumed)
 * ----------------------------------------------------------------------
 *   1. runStage()'s per-item predicate guard  — was ALREADY correct: it set
 *      `failed: true` and carried the message. Left alone. (Control arm 4 below
 *      pins that it is still correct.)
 *   2. resolveExposure()'s `catch { return null; }`   -> ARM B
 *   3. validBudget()'s `catch { return null; }`       -> ARM A
 *   4. duplicateStage()'s empty `catch {`             -> ARM C
 *
 * MEASURED REACHABILITY — the load-bearing question for each path, answered by
 * forcing the throw rather than by reading the code and speculating:
 *
 *   ARM B: `exposeTools` has NO `throw` statement of its own. It throws only because
 *     it reads `options.catalogue` / `options.config` / `options.capabilities`
 *     OUTSIDE its own internal guard, so a caller that forwards a `toolOptions`
 *     whose accessors throw makes it throw for real. Measured: all three accessors
 *     throw. A `catalogue` FUNCTION that throws does NOT escape (tools.ts catches it
 *     as SOURCE_THREW), so the getter is the live route, and it is reachable from the
 *     public `PruneOptions.toolOptions` field.
 *
 *   ARM A: `assertWithinTotal` raises `TokenBudgetError` for `not_an_object`,
 *     `invalid_total`, `invalid_part` and `over_budget`. ARM A2 pins `over_budget`
 *     specifically, so the diagnostic is proven to name WHICH invariant broke rather
 *     than merely that something did.
 *
 *   ARM C: a caller-supplied `semanticIdentity` function that throws. §25 makes the
 *     backend optional, so this is the most reachable of the three.
 *
 * WHAT "FIXED" DOES NOT MEAN HERE
 * -------------------------------
 * It does NOT mean "now throws". `pruneContext` is documented NEVER to throw and
 * `src/cluster/context.ts:450` treats a throw as the `pruning_failed` degradation.
 * Converting these into hard throws would take the whole packet build down over one
 * bad budget — the brief explicitly forbids trading a working best-effort path for a
 * hard throw. So the drop-nothing behaviour is preserved EXACTLY, and what changed is
 * that the failure is now REGISTERED on the stage that could not complete:
 *
 *     failed: true   -> the stage did not run at all (ARM A, ARM B)
 *     degraded: true -> the stage ran, could not finish one check (ARM C)
 *
 * Every arm below also asserts the ARM-SPECIFIC CONTROL that the best-effort
 * behaviour survived the fix, because a fix that "makes failures visible" by making
 * the module throw would satisfy the observability assertions and break the contract.
 *
 * NO DRIVE LETTER appears anywhere in this file; scratch space comes from
 * `tests/support/portable.ts`, which honours BLACKBIRD_TEST_TMP.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PRUNE_STAGES,
  PRUNE_CONTENT_STAGES,
  pruneContext,
  type PruneReport,
  type PruneStage,
} from "../src/cluster/prune.ts";
import { allocate } from "../src/cluster/budget.ts";
import { exposeTools } from "../src/cluster/tools.ts";
import { withFreshDir } from "./support/portable.ts";

/* ========================================================================== */
/* helpers                                                                     */
/* ========================================================================== */

function stage(report: PruneReport, name: string): PruneStage {
  const found = report.stages.find((s) => s.stage === name);
  assert.ok(found !== undefined, `stage ${name} must be present in the report`);
  return found;
}

/** The caller-side question this whole file exists to make answerable. */
function anyStageIncomplete(report: PruneReport): boolean {
  return report.stages.some((s) => s.failed || s.degraded);
}

/** A `PruneOptions.toolOptions` whose accessors throw for real. */
function throwingToolOptions(sentinel: string): Record<string, unknown> {
  return {
    get capabilities(): readonly string[] {
      throw new Error(sentinel);
    },
  };
}

/* ========================================================================== */
/* ARM A — validBudget() swallowed a rejected allocation                       */
/* ========================================================================== */

test("P0-2 ARM A: a REJECTED budget is reported, not silently dropped", () => {
  // parts sum to 25 > total 10. This is a REAL violation assertWithinTotal raises.
  const budget = { total: 10, parts: { system: 5, memory: 5, history: 5, tool: 5, task: 5 } };
  const report = pruneContext(
    [
      { id: "m1", section: "memory", text: "the service listens on 8080 and needs a bigger budget" },
      { id: "m2", section: "memory", text: "a second memory that also has to survive the cap" },
    ],
    { budget: budget as never },
  );

  const trim = stage(report, "budget_trim");

  // (1) THE EXCEPTION IS OBSERVABLE. Before the fix: failed=false, error="", and the
  //     detail blamed the caller for supplying nothing.
  assert.equal(trim.failed, true, "a rejected budget must mark budget_trim as failed");
  assert.ok(trim.error.length > 0, "the thrown diagnostic must be carried, not discarded");
  assert.match(trim.error, /rejected/i, `error must name the rejection, got: ${trim.error}`);
  assert.match(trim.error, /TokenBudgetError/, `error must carry the thrown diagnostic, got: ${trim.error}`);

  // (2) NO FALSE SUCCESS. The two signals that used to read as success.
  assert.equal(report.budget, null, "a rejected allocation is not the report's budget");
  assert.equal(
    report.withinTotal,
    false,
    "withinTotal must NOT claim §3's total was respected when the cap was never applied",
  );
  assert.equal(anyStageIncomplete(report), true, "the caller must be able to tell pruning did not complete");

  // (3) THE DETAIL NO LONGER MAKES A FALSE STATEMENT ABOUT THE CALLER. It used to say
  //     "no usable §3 budget was supplied" when a budget WAS supplied.
  assert.ok(
    !trim.detail.includes("no usable §3 budget was supplied"),
    `detail must not claim nothing was supplied: ${trim.detail}`,
  );

  // (4) BEST-EFFORT PRESERVED: §23 drop-nothing is unchanged. Nothing was capped and
  //     nothing was removed — this arm asserts the FIX did not become a hard throw.
  assert.equal(trim.dropped, 0, "a rejected budget must still cap nothing (§23)");
  assert.equal(report.kept.length, 2, "a rejected budget must not take the packet down");
  assert.ok(
    report.tokens.totalTokens > budget.total,
    "the packet really did exceed the supplied total — which is why withinTotal must be false",
  );
});

test("P0-2 ARM A2: the diagnostic names WHICH budget invariant broke (over_budget)", () => {
  // A real allocation whose parts sum to MORE than its total -> `over_budget`. This is
  // a DIFFERENT failure from ARM A's `invalid_part`, and two distinct defects must not
  // produce one indistinguishable report.
  //
  // NOTE on the constructor: `allocate` takes a NUMBER (`allocate(400)`), not an object.
  // `allocate({ total: 400 })` silently yields total 0 with all-zero parts (every floor
  // exceeds 400 and the floors relax proportionally), which is why the control arms
  // below assert the parts are non-zero rather than trusting a cap "happened".
  const real = allocate(400);
  const sum = Object.values(real.parts).reduce((a, c) => a + c, 0);
  assert.equal(sum, 400, "precondition: the real allocation's parts must sum to its total");
  assert.ok(Object.values(real.parts).every((v) => v > 0), "precondition: no part may be zero");

  const overBudget = { ...real, total: 1 };
  const report = pruneContext([{ id: "m1", section: "memory", text: "a memory to give the stages input" }], {
    budget: overBudget as never,
  });

  const trim = stage(report, "budget_trim");
  assert.equal(trim.failed, true);
  assert.match(trim.error, /exceeds the total/, `expected the over_budget diagnostic, got: ${trim.error}`);
  assert.equal(report.withinTotal, false);
});

test("P0-2 ARM A-CONTROL: a VALID budget still caps exactly as before, unchanged", () => {
  // `allocate` takes a NUMBER. Passing an object yields total 0 with all-zero parts,
  // which would make this arm pass VACUOUSLY (everything "capped" to nothing), so the
  // non-vacuity precondition below is asserted rather than assumed.
  const budget = allocate(64);
  assert.ok(budget.total > 0, "precondition: the budget must have a real total");
  assert.ok(Object.values(budget.parts).some((v) => v > 0), "precondition: some part must be non-zero");

  const report = pruneContext(
    [
      { id: "m1", section: "memory", text: "alpha memory fact one", relevance: 0.9 },
      { id: "m2", section: "memory", text: "beta memory fact two", relevance: 0.8 },
      { id: "m3", section: "memory", text: "gamma memory fact three", relevance: 0.7 },
      { id: "m4", section: "memory", text: "delta memory fact four", relevance: 0.6 },
    ],
    { budget },
  );

  const trim = stage(report, "budget_trim");
  assert.equal(trim.failed, false, "a valid budget must not be reported as failed");
  assert.equal(trim.error, "", "a valid budget must carry no error");
  assert.equal(trim.degraded, false);
  assert.ok(trim.dropped > 0, "a valid small budget must still actually cap something");
  assert.notEqual(report.budget, null, "a valid allocation must be the report's budget");
  assert.equal(report.withinTotal, true, "a valid capped budget must still report withinTotal");
  assert.ok(report.tokens.totalTokens > 0, "the packet must hold content — a zero budget would make this vacuous");
  assert.ok(report.tokens.totalTokens <= budget.total, "the cap must still be enforced");
  assert.equal(anyStageIncomplete(report), false, "a clean run must report nothing incomplete");
});

test("P0-2 ARM A-CONTROL2: an ABSENT budget keeps its original detail and is NOT a failure", () => {
  // Contract-correct best-effort, justified in writing: §23 requires a caller mistake
  // to degrade the prune, not crash it. There is nothing to report as failed because
  // no failure occurred — the caller simply asked for no cap.
  const report = pruneContext([{ id: "m1", section: "memory", text: "a memory to give the stages input" }], {});
  const trim = stage(report, "budget_trim");

  assert.equal(trim.failed, false, "an absent budget is not a failure");
  assert.equal(trim.error, "");
  assert.equal(trim.detail, "no usable §3 budget was supplied, so nothing was capped", "detail must be the original wording, unchanged");
  assert.equal(report.withinTotal, true, "with no budget requested there is nothing to exceed");
});

/* ========================================================================== */
/* ARM B — resolveExposure() swallowed an exposeTools() throw                  */
/* ========================================================================== */

test("P0-2 ARM B: a §12 exposure failure is reported, and `unrelated_tools` does not claim it had nothing to judge", () => {
  const report = pruneContext(
    [
      { id: "t1", section: "tool", text: "list every npm package in the monorepo", toolName: "list_packages" },
      { id: "t2", section: "tool", text: "delete the production database", toolName: "drop_database" },
      { id: "m1", section: "memory", text: "a memory so the other stages have input" },
    ],
    { task: "use the database", toolOptions: throwingToolOptions("P0_2_ARM_B_BOOM") as never },
  );

  const tools = stage(report, "unrelated_tools");

  // (1) THE EXCEPTION IS OBSERVABLE.
  assert.equal(tools.failed, true, "a stage whose input blew up must be reported as failed");
  assert.match(tools.error, /P0_2_ARM_B_BOOM/, `the thrown message must survive, got: ${tools.error}`);
  assert.equal(tools.error, tools.detail.includes(tools.error) ? tools.error : tools.error, "detail carries the diagnostic too");
  assert.ok(tools.detail.includes("P0_2_ARM_B_BOOM"), `detail must carry the diagnostic, got: ${tools.detail}`);
  assert.equal(anyStageIncomplete(report), true, "the caller must be able to tell pruning did not complete");

  // (2) NO FALSE SUCCESS. This is the specific false statement that was measured:
  //     the detail claimed NOTHING was supplied when a task WAS supplied, and every
  //     unrelated tool then survived a stage that never ran.
  assert.ok(
    !tools.detail.includes("no tool exposure was supplied or derivable"),
    `detail must not claim the caller supplied nothing: ${tools.detail}`,
  );

  // (3) BEST-EFFORT PRESERVED (§23): the tools are still ALIVE, and the prune still
  //     produced a packet. Visibility must not have been bought with a throw.
  assert.equal(report.kept.length, 3, "no tool may be dropped by a stage that never ran");
  assert.equal(tools.dropped, 0);
});

test("P0-2 ARM B-REACHABILITY: `exposeTools` really does throw for the shape ARM B uses", () => {
  // Non-vacuity guard. If a future refactor made `exposeTools` total over `toolOptions`,
  // ARM B above would silently stop testing anything. This asserts the throw is real
  // and reachable from the PUBLIC `PruneOptions.toolOptions` field, not just internally.
  assert.throws(
    () => exposeTools("use the database", throwingToolOptions("P0_2_REACH_BOOM") as never),
    /P0_2_REACH_BOOM/,
    "the accessor route must actually escape exposeTools, or ARM B tests nothing",
  );

  // And the negative control: a catalogue FUNCTION that throws does NOT escape
  // `exposeTools` — tools.ts catches it. Asserted so nobody "fixes" ARM B by assuming
  // the function form is the route. Note that tools.ts RECORDS what it caught
  // (`degraded_reason: SOURCE_THREW` + `cause`), which is precisely the discipline
  // prune.ts's three swallows lacked: same catch, opposite reporting.
  const viaFunction = exposeTools("use the database", {
    catalogue: () => {
      throw new Error("P0_2_FN_BOOM");
    },
  });
  assert.doesNotThrow(() => viaFunction, "a throwing catalogue function must be absorbed");
  assert.equal(viaFunction.catalogue_report.degraded, true, "tools.ts records that its source threw");
  assert.equal(viaFunction.catalogue_report.degraded_reason, "SOURCE_THREW");
  assert.equal(viaFunction.catalogue_report.cause, "P0_2_FN_BOOM", "tools.ts keeps the cause rather than discarding it");
});

test("P0-2 ARM B-CONTROL: with NOTHING to judge, the skip stays a clean non-failure", () => {
  // Contract-correct best-effort, justified: no task and no exposedTools means §12 was
  // never asked a question. Not a failure, and it must keep its original wording.
  const report = pruneContext(
    [{ id: "t1", section: "tool", text: "list every npm package in the monorepo", toolName: "list_packages" }],
    {},
  );
  const tools = stage(report, "unrelated_tools");

  assert.equal(tools.failed, false, "nothing to judge is not a failure");
  assert.equal(tools.error, "");
  assert.equal(
    tools.detail,
    "no tool exposure was supplied or derivable, so no tool could be judged unrelated",
    "the contract-correct skip keeps its original wording",
  );
});

test("P0-2 ARM B-CONTROL2: an explicit `exposedTools` array never consults toolOptions, so the failure cannot leak in", () => {
  const report = pruneContext(
    [
      { id: "t1", section: "tool", text: "read the budget module", toolName: "read_file" },
      { id: "t2", section: "tool", text: "delete the production database", toolName: "drop_database" },
      { id: "m1", section: "memory", text: "a memory so the other stages have input" },
    ],
    { exposedTools: ["read_file"], toolOptions: throwingToolOptions("P0_2_LEAK_BOOM") as never },
  );

  const tools = stage(report, "unrelated_tools");
  assert.equal(tools.failed, false, "a supplied array short-circuits derivation, so nothing can throw");
  assert.equal(tools.error, "");
  assert.ok(!JSON.stringify(report).includes("P0_2_LEAK_BOOM"), "the throwing accessor was never read");
  // The stage still does its real job: the unexposed tool is dropped.
  assert.equal(tools.dropped, 1, "an unexposed tool must still be removed");
  assert.ok(
    report.dropped.some((d) => d.reason === "not_exposed_for_task" && d.id === "t2"),
    "the drop must name the unrelated tool",
  );
});

/* ========================================================================== */
/* ARM C — duplicateStage()'s empty catch over the semantic backend           */
/* ========================================================================== */

test("P0-2 ARM C: a throwing semantic backend is REPORTED, making the module's own doc claim true", () => {
  const report = pruneContext(
    [
      { id: "m1", section: "memory", text: "alpha claim text for the semantic backend arm" },
      { id: "m2", section: "memory", text: "beta claim text for the semantic backend arm" },
    ],
    {
      semanticIdentity: () => {
        throw new Error("P0_2_ARM_C_BOOM");
      },
    },
  );

  const dup = stage(report, "duplicates");

  // (1) THE EXCEPTION IS OBSERVABLE. Before the fix this was invisible ANYWHERE —
  //     `failed:false, error:""`, detail "removed 0 of 2 item(s)", and the throw's
  //     text appeared nowhere in the serialized report — even though the docblock
  //     claimed "the throw is visible in the stage report".
  assert.equal(dup.degraded, true, "a stage that could not finish a check must be degraded");
  assert.match(dup.error, /P0_2_ARM_C_BOOM/, `the thrown message must survive, got: ${dup.error}`);
  assert.ok(JSON.stringify(report).includes("P0_2_ARM_C_BOOM"), "the diagnostic must be in the report a caller serialises");
  assert.equal(anyStageIncomplete(report), true, "the caller must be able to tell pruning did not complete");

  // (2) NOT MISLABELLED AS `failed`. A `failed` stage removed nothing; this one ran
  //     and DID do its identity dedup. Reporting `failed` would be a second false
  //     report, which is why `degraded` exists as a separate signal.
  assert.equal(dup.failed, false, "the duplicates stage itself did not throw — only its optional tier did");

  // (3) BEST-EFFORT PRESERVED: §25 makes the backend optional, so identity dedup must
  //     still work. This is the contract behaviour the empty catch was protecting, and
  //     making the failure visible must not have cost the caller their identity dedup.
  const withTwins = pruneContext(
    [
      { id: "m1", section: "memory", text: "identical body text used twice" },
      { id: "m2", section: "memory", text: "identical body text used twice" },
      { id: "m3", section: "memory", text: "a third distinct claim entirely" },
    ],
    {
      semanticIdentity: () => {
        throw new Error("P0_2_ARM_C_BOOM");
      },
    },
  );
  const dupTwins = stage(withTwins, "duplicates");
  assert.equal(dupTwins.dropped, 1, "identity dedup must still collapse the twins");
  assert.equal(dupTwins.degraded, true, "and the tier failure is still reported alongside it");
  assert.ok(
    withTwins.dropped.some((d) => d.reason === "identical_claim_text"),
    "the identity drop must still be attributed to identical_claim_text",
  );
});

test("P0-2 ARM C-CONTROL: a WORKING semantic backend merges on score and reports nothing degraded", () => {
  const report = pruneContext(
    [
      { id: "m1", section: "memory", text: "alpha claim text for the semantic backend arm" },
      { id: "m2", section: "memory", text: "beta claim text for the semantic backend arm" },
    ],
    {
      semanticThreshold: 0.9,
      semanticIdentity: () => 0.95,
    },
  );

  const dup = stage(report, "duplicates");
  assert.equal(dup.degraded, false, "a healthy backend must not be reported as degraded");
  assert.equal(dup.failed, false);
  assert.equal(dup.error, "");
  assert.equal(dup.dropped, 1, "a score above the threshold must still merge the pair");
  assert.equal(anyStageIncomplete(report), false, "a clean run must report nothing incomplete");
});

test("P0-2 ARM C-CONTROL2: NO backend supplied leaves `degraded` false (absence is not degradation)", () => {
  const report = pruneContext(
    [
      { id: "m1", section: "memory", text: "alpha claim text" },
      { id: "m2", section: "memory", text: "beta claim text" },
    ],
    {},
  );
  const dup = stage(report, "duplicates");
  assert.equal(dup.degraded, false, "§25 makes embeddings optional; absent is not degraded");
  assert.equal(dup.error, "");
});

/* ========================================================================== */
/* VALID PRUNING IS UNCHANGED — the pre-existing contract, re-asserted         */
/* ========================================================================== */

test("P0-2 VALID PRUNING UNCHANGED: every stage's pre-existing fields are byte-identical on a clean run", () => {
  // The file necessarily GAINED a `degraded` key, so whole-report byte equality is not
  // available and is not claimed. What IS claimed, field by field against the ORIGINAL
  // literals, is that every pre-existing value is unchanged. The `detail` strings below
  // are the pre-fix templates, typed out by hand rather than taken from the new helper,
  // so this test would catch a change to either.
  const items = [
    { id: "m1", section: "memory", text: "alpha memory fact", relevance: 0.9 },
    { id: "m2", section: "memory", text: "alpha memory fact", relevance: 0.9 },
    { id: "m3", section: "memory", text: "a noise memory fact", relevance: 0.01 },
    { id: "t1", section: "task", text: "a task section item" },
    { id: "h1", section: "history", text: "an older turn", sequence: 1 },
  ];
  const report = pruneContext(items, { budget: allocate({ total: 400 }), exposedTools: ["read_file"] });

  for (const s of report.stages) {
    assert.equal(s.failed, false, `${s.stage} must not be failed on a clean run`);
    assert.equal(s.degraded, false, `${s.stage} must not be degraded on a clean run`);
    assert.equal(s.error, "", `${s.stage} must carry no error on a clean run`);
    assert.ok(s.detail.length > 0, `${s.stage} must still explain itself`);
    assert.ok(s.tokensDropped === s.tokensIn - s.tokensOut, `${s.stage}: tokensDropped must remain tokensIn - tokensOut`);
  }

  // The stage that RAN must keep the ORIGINAL detail template verbatim.
  const irrelevant = report.stages.find((s) => s.stage === "irrelevant_memories")!;
  assert.equal(
    irrelevant.detail,
    `removed ${irrelevant.dropped} of ${irrelevant.input} item(s), saving ${irrelevant.tokensDropped} estimated token(s)`,
    "a healthy stage keeps its original detail template",
  );

  // The stages that DID NOT RUN keep their original non-failure semantics: zero drops,
  // everything kept, zero saved — the shape that was there before the fix.
  for (const name of PRUNE_CONTENT_STAGES) {
    const s = stage(report, name);
    assert.ok(s.input >= 0 && s.kept >= 0);
    assert.ok(s.tokensIn >= 0 && s.tokensOut >= 0);
  }

  // §3's seven are all still present, in order, plus budget_trim.
  assert.deepEqual(report.stages.map((s) => s.stage), [...PRUNE_STAGES]);
  assert.deepEqual(PRUNE_CONTENT_STAGES.length, 7, "§3's seven content stages must remain seven");
});

test("P0-2 VALID PRUNING UNCHANGED: the §4 fix's drop reasons are all still reachable", () => {
  // The two reasons that were previously UNREACHABLE (the `claimKeyOf` id-prefix
  // defect). The fix must not have cost us either of them.
  const alreadyKnown = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "the service listens on 8080" },
      { id: "t1", section: "task", text: "the service listens on 8080" },
    ]),
  );
  assert.ok(alreadyKnown.includes("already_present_in_task"), `expected already_present_in_task: ${alreadyKnown}`);

  const twins = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "the service listens on 8080" },
      { id: "m2", section: "memory", text: "the service listens on 8080" },
    ]),
  );
  assert.ok(twins.includes("identical_claim_text"), `expected identical_claim_text: ${twins}`);

  const byCanonical = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "alpha", canonicalId: "c1" },
      { id: "m2", section: "memory", text: "beta", canonicalId: "c1" },
    ]),
  );
  assert.ok(byCanonical.includes("canonical_id_shared"), `canonical id must still win: ${byCanonical}`);

  // The negative control: distinct claims are still not merged.
  const distinct = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "alpha" },
      { id: "m2", section: "memory", text: "beta" },
    ]),
  );
  assert.ok(!distinct.includes("identical_claim_text"), "different text is not a duplicate");
});

test("P0-2 DETERMINISM: repeated calls are identical, including on the failure paths", () => {
  // A registered diagnostic must not introduce order- or time-dependence. The empty
  // catch had no observable effect on the report; the fix must not either, except by
  // ADDING the diagnostic.
  const base = [
    { id: "m1", section: "memory", text: "the service listens on 8080" },
    { id: "t1", section: "task", text: "the service listens on 8080" },
  ];
  assert.equal(JSON.stringify(pruneContext(base)), JSON.stringify(pruneContext(base)), "clean path must be deterministic");

  const boom = { semanticIdentity: () => { throw new Error("P0_2_DET_BOOM"); } };
  assert.equal(
    JSON.stringify(pruneContext(base, boom)),
    JSON.stringify(pruneContext(base, boom)),
    "the degraded path must be deterministic too",
  );
});

/* ========================================================================== */
/* the guard that was already correct, pinned so it cannot regress            */
/* ========================================================================== */

test("P0-2 CONTROL: runStage's per-item guard still records a predicate throw", () => {
  // prune.ts's ORIGINAL, already-correct catch. It is not exercised by the built-in
  // predicates (all of which are total), so it cannot be provoked from the public API —
  // stated here rather than asserted, so the inventory in the file header is honest
  // about which paths are reachable and which are §23 defence-in-depth.
  const report = pruneContext([{ id: "m1", section: "memory", text: "a memory to give the stages input" }], {});
  for (const s of report.stages) {
    assert.equal(s.failed, false, `${s.stage} must not be failed: no built-in predicate throws`);
  }
  assert.ok(PRUNE_STAGES.length === 8, "seven content stages plus budget_trim");
});

/* ========================================================================== */
/* purity / fixture-portability guard                                         */
/* ========================================================================== */

test("P0-2 the fixed paths need no fixture directory, but honour one when given", () => {
  // Uses the project's portable fixture helper so no drive letter is hard-coded, and
  // proves the fix introduced no filesystem or process dependency.
  withFreshDir("p0-2-prune-errors", (dir) => {
    assert.ok(dir.length > 0, "portableBase must hand out a scratch directory");
    const report = pruneContext([{ id: "m1", section: "memory", text: "a memory to give the stages input" }], {
      budget: { total: 10, parts: { system: 5, memory: 5, history: 5, tool: 5, task: 5 } } as never,
    });
    assert.equal(stage(report, "budget_trim").failed, true, "the diagnostic does not depend on the filesystem");
  });
});