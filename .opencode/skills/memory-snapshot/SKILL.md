---
name: Memory Snapshot
description: Call to record structured project or task state - objective, current_state, completed, in_progress, blocked, decisions, evidence, important_files, next_action. Use at meaningful checkpoints, before a risky refactor, before handing work off, or when context is about to be compacted. Covers the twelve fields, evidence requirements, the deduplication rule, and the automatically extracted knowledge candidates, which are always UNPROVEN.
---

Principle: a snapshot is a checkpoint that changed. Recording an unchanged state is not progress.

Tool names below carry the `bb_` prefix from the MCP server named `bb` in `opencode.json`; OpenCode V2 exposes every MCP tool as `<server>_<tool>`.

**BlackBirdDB does not guarantee secret redaction.** Snapshot fields are stored exactly
as you send them. Do not put a credential, token or an entire tool dump into
`evidence[].evidence` — put the one line that supports the claim.

## When to snapshot

- A meaningful unit of work finished, or a new blocker appeared.
- Before a risky large refactor.
- Before handing the task to someone else or ending a work session.
- You know the state just changed and you will not be idle soon - there is no automatic path, so an unparked state is never snapshotted for you.

## When not to snapshot

- After trivial tool calls: a read, a search, a single edit that changed no decision and no plan.
- Repeatedly inside one unchanged state. An identical snapshot creates no record, so the extra call is pure overhead.
- To narrate what you are about to do. `next_action` is the next concrete step, not a diary.

## The twelve fields

`bb_memory_snapshot` takes nine; the server derives the last three.

- `objective` — one sentence: what this task is.
- `current_state` — what is true right now, in one or two sentences.
- `completed` — array of finished items.
- `in_progress` — array of items being worked on.
- `blocked` — array of blockers, each naming what is missing or who must decide.
- `decisions` — array of decisions made, each carrying its reason.
- `evidence` — array, described below. Required.
- `important_files` — array of paths that matter for continuing the work.
- `next_action` — the single next concrete step.

Derived by the server and never supplied by you: `timestamp`, `project`, `session_id`.

A missing required field is REJECTED with a message naming the missing fields, not
silently filled in. Fix the field and call again.

## Evidence entries: claim versus evidence

Each element of `evidence` is one object with `claim`, `status`, `evidence`, `at`.

- `claim` — the specific assertion, one line, falsifiable.
- `status` — `PROVEN`, `UNPROVEN`, or `BLOCKED`.
- `evidence` — the actual output, error text, or diff that supports the claim. Not a description of how to obtain it.
- `at` — ISO-8601 timestamp of when you observed it.

A `PROVEN` claim carries real evidence taken from the surface where the capability
should work. An `UNPROVEN` claim states what was attempted, what was not yet observed,
and what is missing. `SUPERSEDED` never appears in a claim you write — it belongs to a
record the system retired, not to state you are asserting now.

**Keep claim and evidence separate.** A claim you cannot support is still worth
recording — mark it `UNPROVEN` and say what is missing. What is not acceptable is
marking it `PROVEN` because it sounds right.

## Deduplication

The server hashes the snapshot body with `timestamp` and `session_id` dropped out. If
that hash equals the project's latest snapshot, the call writes nothing and returns the
existing `id` with `created: false` and `reason: "unchanged"`.

So re-sending an unchanged snapshot neither duplicates nor records anything. If a
snapshot was rejected for a missing field, fix that field — do not reword the state to
force a new row into existence.

## Knowledge candidates — automatic, and always UNPROVEN

**You do not extract candidates. The server does it, from `decisions`, `completed`,
`blocked` and `evidence[].claim`, after the snapshot is stored.** The response carries:

- `candidates` — how many were extracted. `0` is a normal answer.
- `candidates_error` — present only if extraction failed. **This is reported on an
  otherwise successful call**, so a `candidates_error` does not mean the snapshot was
  lost. The snapshot is stored; only the mining failed.

Every candidate is `UNPROVEN`, permanently. There is no path — and no argument — by
which a candidate becomes `PROVEN`. When you later `bb_memory_save` a record carrying
the same claim, the candidate is *pointed at* that record; the candidate's own status
does not change.

**So the review is yours.** A candidate is a claim the system noticed, not a fact it
verified:

- **Review the candidates the response reported.** Do not assume a mined claim is
  right because it was mined.
- **Promote a claim into real knowledge only by actually confirming it** — then
  `bb_memory_save` it with its own `evidence` and `meta.evidence_kind`. That new
  record's status is earned; the candidate's is not.
- **A candidate is not a record you can quote.** It has no body, and its id is not a
  stable handle for the claim, so do not cite a candidate id as a source.
- Leave a candidate alone if you cannot confirm it. An unpromoted `UNPROVEN` candidate
  costs nothing and asserts nothing.

## There is no automatic path

The BBDB OpenCode plugin (`src/plugin`) *can* snapshot on idle and compaction, but it is
not registered in any active OpenCode config. Assume nothing is snapshotted for you: no
background process takes a snapshot, so every snapshot is the explicit `bb_memory_snapshot`
call above - and only an explicit call extracts the candidates. If candidate mining matters
at that moment, take the snapshot yourself.