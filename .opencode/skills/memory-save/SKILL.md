---
name: Memory Save
description: Call when you learn something that outlives this session - an architecture decision, a verified fix, a project constraint, a recurring failure pattern, or a durable project fact. Covers durable knowledge versus noise, the evidence required before PROVEN, and what CREATED, UNCHANGED, SUPERSEDE and CONFLICT each require.
---

Principle: save the fact, not the act. A claim is not evidence.

Tool names below carry the `bb_` prefix from the MCP server named `bb` in
`opencode.json`; OpenCode V2 exposes every MCP tool as `<server>_<tool>`.

**BlackBirdDB does not guarantee secret redaction.** There is no filter on the write
path: a credential in `title`, `body`, `meta` or `evidence` is stored in plain text and
replayed on every recall. Do not save one, or a tool output containing one.

## Do not save

Operational noise. Each junk record costs context on every future recall and buries the
real facts.

- Ordinary file reads, temporary commands, intermediate tool results, and obvious agent
  actions (reading, listing, retrying, reformatting, re-running a test you already ran).
- Anything re-derivable from the repository in under a minute.

## Do save

- Architectural decisions, with the reason behind them.
- Verified fixes: the failure, the cause, the fix.
- Project constraints not expressed in the code.
- Recurring failure patterns that cost time whenever rediscovered.
- User decisions and stated preferences for this project.
- Durable facts: tool versions, entry points, non-obvious couplings.

Test: it will still be true and useful in a week, and it is not in the repository.

## Record shape

`bb_memory_save` takes `title`, `body`, `kind`, and optionally `project`, `status`,
`evidence`, `supersedes`, `meta`. `session_id` is derived by the server, not an argument.

- `kind` is one of `fact`, `decision`, `constraint`, `failure`, `fix`.
- `title` is at most 120 characters and is the only body text that appears in search
  results. Make it findable on its own. `body` holds the detail: cause, consequence.
- One record per fact, never a growing progress log.

## Status and evidence

The default status is `UNPROVEN`. Saving alone never makes a record `PROVEN`.

Set `status: PROVEN` only when both hold:

1. `evidence` is a non-empty string carrying the actual output you saw, and
2. `meta.evidence_kind` is one of `command_output`, `test_run`, `file_read`,
   `api_response`, `user_statement`.

Otherwise the call is REJECTED. A launched command, a granted permission, an existing
function, or your expectation that it works - none of these is evidence.

Evidence must come from the surface where the capability should work. "I ran the test"
is not evidence; the test output is. If you have not observed that surface, the status
stays `UNPROVEN` and you name what is missing. If work is stuck, `status: BLOCKED` is
honest.

**Never pass `status: SUPERSEDED`.** It is set by the system when a later record
supersedes this one, and it is rejected as a caller-supplied value. Superseding a
`PROVEN` record requires the replacement to carry its own `evidence` and
`meta.evidence_kind`; an unevidenced replacement is rejected.

## Stability - set it in the words, not in a field

There is **no `stability` argument**. The server classifies each record `durable` /
`normal` / `volatile` from its `kind`, `title` and `body`, and that class decides how
fast the record decays in ranking. There is nothing to pass.

If a record *must* read as volatile (a version, a config, a workaround, runtime
behaviour) or as durable (an invariant, an architecture, a permanent rule), write that
in the title and body. The classifier only sees the words, and a record it puts in the
wrong class ranks wrongly.

## Read the verdict - and act on CONFLICT

Every save returns a dedup verdict:

| `dedup_classification` | meaning | what you do |
|---|---|---|
| `CREATED` | genuinely new knowledge | nothing; a row was written |
| `UNCHANGED` | a canonical record already says this | **do not save it again**; read `dedup_match_id` instead |
| `SUPERSEDE` | `supersedes` named a live record | the old one is now history |
| `CONFLICT` | this contradicts something already stored | **resolve it - see below** |

`dedup_reason` is a stable machine token, not prose. `dedup_match_id` names the record
matched; `dedup_inspected` counts the live same-scope rows examined.

The verdict is **advisory and computed after the write** - it describes what the system
decided, never what it did. `deduplicated` and `superseded` say whether a row was
written at all.

### What you MUST do about `CONFLICT`

**An existing `PROVEN` record is never modified automatically. Nothing resolves this for
you, and nothing was quietly overwritten.**

1. `bb_memory_get` the `dedup_match_id` and read its body. Do not decide from titles.
2. Decide which side is true from evidence taken at the surface where the capability
   really works - not from which record is newer.
3. Then one of:
   - **The new claim is wrong** -> discard it. Say so.
   - **The old claim is wrong** -> `bb_memory_save` the correction with `supersedes` set
     to the old `id`, carrying its own evidence. The old record becomes `SUPERSEDED` and
     stays readable.
   - **Both hold, or a human must decide** -> report the conflict with both ids and both
     claims. Do not paper over it with a vague merged record.

A response that reports `CONFLICT` and then moves on has silently created two current
claims about one subject - exactly the outcome the signal exists to prevent.

`CONFLICT_DETECTED` can also appear on a **search**, describing contradictions among the
hits you were just shown. Same rule: resolve it or report it, do not average it away.

`promoted_candidates` counts snapshot candidates whose claim you just confirmed. A
candidate is mined from a snapshot, always `UNPROVEN`, and is never promoted by this
mechanism. To make one real, save it as a record with its own evidence.

## Choosing the lifecycle operation

Use `memory_save` for a genuinely new record. Before saving, search the relevant
project and read the likely match with `memory_get`.

- If the claim is already present, do not create a second copy. Use the existing
  record or call `memory_lifecycle` with `reinforce` when an independent source
  adds useful provenance.
- Use `memory_lifecycle` `supersede` only for an explicit, evidenced replacement
  in the same project and kind. A repeated claim does not prove a replacement.
- Use `retract` for a claim shown to be wrong or unresolved, and `archive` when
  it is retained history that should not compete with the current state. Both
  preserve the original record and require a reason.
- Use `merge` only for folded-identical title and body in the same scope. Similar
  text, different conditions, or conflicting provenance must remain separate.

There is no automatic extractor that turns a whole conversation into memories.
The model chooses whether to save; declining a temporary status, hypothesis,
duplicate, or unsupported detail is often the correct result.
