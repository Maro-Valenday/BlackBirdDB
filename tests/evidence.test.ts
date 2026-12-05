/**
 * Proof-oriented state rules (SPEC.md §7).
 *
 * Every rejection in this file has a positive twin: the same call with the
 * missing requirement supplied must be accepted. A rule set that refuses
 * everything would otherwise pass a suite of refusals alone.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ALLOWED_EVIDENCE_KINDS,
  DEFAULT_STATUS,
  RECORD_STATUSES,
  assertStatus,
  decideStatus,
  evidenceKindOf,
  isEvidenceKind,
  isRecordStatus,
} from "../src/core/evidence.ts";
import { BlackBirdError } from "../src/core/store.ts";

const EVIDENCE = "node --test exited 0: pass 12 fail 0";
const KIND = { evidence_kind: "test_run" } as const;

test("status defaults to UNPROVEN when the caller supplies none", () => {
  for (const request of [{}, { status: undefined }, { status: "" }, { status: null }]) {
    const decision = decideStatus(request);
    assert.equal(decision.ok, true);
    assert.equal(decision.ok && decision.status, DEFAULT_STATUS);
    assert.equal(decision.ok && decision.status !== "PROVEN", true, "saving alone is never PROVEN");
  }
  // The default is real even when evidence is present but no status was asked for.
  const withEvidence = decideStatus({ evidence: EVIDENCE, meta: KIND });
  assert.equal(withEvidence.ok && withEvidence.status, "UNPROVEN");
});

test("PROVEN without evidence is rejected and names what is missing", () => {
  const decision = decideStatus({ status: "PROVEN", meta: KIND });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.code, "PROVEN_REJECTED");
  assert.match(decision.ok === false ? decision.message : "", /requires actual evidence/i);

  // Positive twin: the same call with evidence supplied is accepted.
  const twin = decideStatus({ status: "PROVEN", evidence: EVIDENCE, meta: KIND });
  assert.equal(twin.ok, true);
  assert.equal(twin.ok && twin.status, "PROVEN");

  // Whitespace is not evidence.
  const blank = decideStatus({ status: "PROVEN", evidence: "   \n\t ", meta: KIND });
  assert.equal(blank.ok, false);
});

test("PROVEN with evidence but no evidence_kind is rejected and lists the allowed kinds", () => {
  const decision = decideStatus({ status: "PROVEN", evidence: EVIDENCE });
  assert.equal(decision.ok, false);
  assert.match(decision.ok === false ? decision.message : "", /meta\.evidence_kind/);
  for (const kind of ALLOWED_EVIDENCE_KINDS) {
    assert.match(decision.ok === false ? decision.message : "", new RegExp(kind));
  }

  // Positive twin.
  assert.equal(decideStatus({ status: "PROVEN", evidence: EVIDENCE, meta: { evidence_kind: "command_output" } }).ok, true);
});

test("PROVEN with an unknown evidence_kind is rejected", () => {
  const decision = decideStatus({
    status: "PROVEN",
    evidence: EVIDENCE,
    meta: { evidence_kind: "it_looked_fine_to_me" },
  });
  assert.equal(decision.ok, false);
  assert.match(decision.ok === false ? decision.message : "", /not an allowed kind/);
});

test("PROVEN with an allowed evidence_kind is accepted for every allowed kind", () => {
  assert.deepEqual([...ALLOWED_EVIDENCE_KINDS], [
    "command_output",
    "test_run",
    "file_read",
    "api_response",
    "user_statement",
  ]);
  for (const kind of ALLOWED_EVIDENCE_KINDS) {
    const decision = decideStatus({ status: "PROVEN", evidence: EVIDENCE, meta: { evidence_kind: kind } });
    assert.equal(decision.ok, true, `${kind} must be accepted`);
    assert.equal(decision.ok && decision.status, "PROVEN");
  }
  // The negative twin of that loop: one kind outside the closed list is refused.
  assert.equal(decideStatus({ status: "PROVEN", evidence: EVIDENCE, meta: { evidence_kind: "test-run" } }).ok, false);
  assert.equal(decideStatus({ status: "PROVEN", evidence: EVIDENCE, meta: { evidence_kind: 7 } }).ok, false);
});

test("retiring a PROVEN record requires the replacement to carry its own evidence", () => {
  type StatusCall = Parameters<typeof decideStatus>[0];
  const over = (target: string, replacement: StatusCall) =>
    decideStatus({ supersedesId: "rec_old", supersedesStatus: target, ...replacement });
  const overProven = (replacement: StatusCall) => over("PROVEN", replacement);

  // ALLOWED over a PROVEN target. The replacement's own status is NOT
  // restricted: an evidenced PROVEN replacement is a better proof retiring an
  // older one, and an evidenced BLOCKED replacement is the honest way to park a
  // contradiction. Proven knowledge must not be immutable.
  const better = overProven({ status: "PROVEN", evidence: EVIDENCE, meta: KIND });
  assert.equal(better.ok, true);
  assert.equal(better.ok && better.status, "PROVEN");

  const parked = overProven({ status: "BLOCKED", evidence: EVIDENCE, meta: KIND });
  assert.equal(parked.ok, true);
  assert.equal(parked.ok && parked.status, "BLOCKED");

  // REJECTED over a PROVEN target when either half of the replacement's own
  // proof is missing, naming the target and the half that is missing.
  const unevidenced = overProven({ status: "BLOCKED" });
  assert.equal(unevidenced.ok, false);
  const unevidencedMessage = unevidenced.ok === false ? unevidenced.message : "";
  assert.match(unevidencedMessage, /rec_old is already PROVEN/);
  assert.match(unevidencedMessage, /evidence/i);

  const unkinded = overProven({ status: "BLOCKED", evidence: EVIDENCE });
  assert.equal(unkinded.ok, false);
  const unkindedMessage = unkinded.ok === false ? unkinded.message : "";
  assert.match(unkindedMessage, /rec_old is already PROVEN/);
  assert.match(unkindedMessage, /meta\.evidence_kind/);

  // Whitespace is not evidence, and a kind outside the closed list is not a
  // kind: each is the "missing half" the rule names, so each is refused.
  assert.equal(overProven({ status: "BLOCKED", evidence: "   \n\t " }).ok, false);
  assert.equal(overProven({ status: "BLOCKED", evidence: EVIDENCE, meta: { evidence_kind: "gossip" } }).ok, false);

  // The guard looks at the EVIDENCE, not at the requested status: an UNPROVEN or
  // BLOCKED replacement missing either half is refused just as firmly.
  assert.equal(overProven({ status: "UNPROVEN" }).ok, false);
  assert.equal(overProven({ status: "PROVEN", meta: KIND }).ok, false);
  assert.equal(overProven({ status: "PROVEN", evidence: EVIDENCE }).ok, false);

  // Positive twin: over a NON-PROVEN target every unevidenced call above is
  // allowed. This contrast is the rule; without it the refusals prove nothing.
  for (const target of ["UNPROVEN", "BLOCKED"]) {
    assert.equal(over(target, { status: "PROVEN", evidence: EVIDENCE, meta: KIND }).ok, true, target);
    assert.equal(over(target, { status: "BLOCKED", evidence: EVIDENCE, meta: KIND }).ok, true, target);
    assert.equal(over(target, { status: "BLOCKED" }).ok, true, `${target}: an unevidenced parking claim is fine`);
    assert.equal(over(target, { status: "UNPROVEN" }).ok, true, target);
  }

  // A PROVEN replacement missing evidence is refused even over a NON-PROVEN
  // target, but that is the plain PROVEN rule and it must not blame the target:
  // the two rejections have to be tellable apart by the caller.
  const provenNoEvidence = over("UNPROVEN", { status: "PROVEN", meta: KIND });
  assert.equal(provenNoEvidence.ok, false);
  const provenNoEvidenceMessage = provenNoEvidence.ok === false ? provenNoEvidence.message : "";
  assert.match(provenNoEvidenceMessage, /requires actual evidence/i);
  assert.doesNotMatch(provenNoEvidenceMessage, /already PROVEN/);

  // The default status is UNPROVEN, but it is still a replacement status. It
  // must not bypass the same evidence guard merely because the caller omitted
  // `status`.
  const omittedStatus = overProven({});
  assert.equal(omittedStatus.ok, false);
  assert.equal(omittedStatus.ok === false && omittedStatus.code, "SUPERSEDE_UNEVIDENCED");
});

test("a caller cannot set SUPERSEDED", () => {
  const decision = decideStatus({ status: "SUPERSEDED" });
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.code, "STATUS_SUPERSEDED_NOT_SETTABLE");
  assert.match(decision.ok === false ? decision.message : "", /only by the supersede operation/i);

  // Even a fully evidenced PROVEN request cannot smuggle SUPERSEDED through.
  assert.equal(decideStatus({ status: "SUPERSEDED", evidence: EVIDENCE, meta: KIND }).ok, false);

  // Positive twin: SUPERSEDED is a real status of a row, just never a request.
  assert.equal(RECORD_STATUSES.includes("SUPERSEDED"), true);
});

test("an unknown status is rejected and the allowed set is named", () => {
  for (const bad of ["proven", "PROVEN ", "DONE", "UNPROVEN\n"]) {
    const decision = decideStatus({ status: bad });
    assert.equal(decision.ok, false, `${JSON.stringify(bad)} must be rejected`);
    assert.equal(decision.ok === false && decision.code, "STATUS_INVALID");
  }
  const decision = decideStatus({ status: "DONE" });
  assert.match(decision.ok === false ? decision.message : "", /allowed values are/);

  // Positive twin: each settable status is accepted.
  for (const status of ["UNPROVEN", "BLOCKED"] as const) {
    const decision = decideStatus({ status });
    assert.equal(decision.ok, true);
    assert.equal(decision.ok && decision.status, status);
  }
});

test("UNPROVEN and BLOCKED are accepted, with or without evidence attached", () => {
  assert.equal(decideStatus({ status: "BLOCKED" }).ok, true);
  assert.equal(decideStatus({ status: "BLOCKED", evidence: "waiting on upstream API" }).ok, true);
  assert.equal(decideStatus({ status: "UNPROVEN", meta: KIND }).ok, true);

  // BLOCKED is never auto-upgraded: the rules have no path that turns a BLOCKED
  // request into PROVEN without evidence.
  const blocked = decideStatus({ status: "BLOCKED", evidence: EVIDENCE, meta: KIND });
  assert.equal(blocked.ok && blocked.status, "BLOCKED", "evidence alone does not upgrade BLOCKED to PROVEN");
});

test("assertStatus throws a BlackBirdError carrying the code and reasons", () => {
  assert.equal(assertStatus({ status: "UNPROVEN" }).status, "UNPROVEN");

  assert.throws(
    () => assertStatus({ status: "PROVEN" }),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal(error.code, "PROVEN_REJECTED");
      assert.ok(Array.isArray(error.details["reasons"]));
      assert.ok((error.details["reasons"] as string[]).length >= 1);
      return true;
    },
  );
});

test("status and kind predicates classify exactly the documented sets", () => {
  for (const status of RECORD_STATUSES) assert.equal(isRecordStatus(status), true);
  assert.equal(isRecordStatus("proven"), false);
  assert.equal(isRecordStatus(undefined), false);
  for (const kind of ALLOWED_EVIDENCE_KINDS) assert.equal(isEvidenceKind(kind), true);
  assert.equal(isEvidenceKind("gossip"), false);
  assert.equal(evidenceKindOf({ evidence_kind: "file_read" }), "file_read");
  assert.equal(evidenceKindOf({ evidence_kind: 12 }), null);
  assert.equal(evidenceKindOf(undefined), null);
});
