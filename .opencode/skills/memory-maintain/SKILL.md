---
name: Memory Maintain
description: Call when memory conflicts with itself or with the code, when a fact has changed and the old version must be retired, or when recall returns noise. Covers contradictions, stale volatile records, duplicate results, broken supersede chains, and why nothing is silently deleted.
---

Principle: fix knowledge forward. Never remove a record to make search look tidy.

Tool names below carry the `bb_` prefix from the MCP server named `bb` in `opencode.json`; OpenCode V2 exposes every MCP tool as `<server>_<tool>`.

**BlackBirdDB does not guarantee secret redaction.** A correction you write into a
record body is stored in plain text and replayed on every future recall. Do not paste a
credential into a correction.

## Nothing here is destructive

There is no delete operation. The five tools are `memory_search`, `memory_get`,
`memory_save`, `memory_snapshot`, and `memory_lifecycle`. `memory_lifecycle`
provides explicit reinforce, supersede, retract, merge, and archive transitions;
all of them preserve the original row. Do not simulate a delete by saving a
correction and then immediately superseding it with more noise - two calls of
noise are still noise.

## Finding contradictions

`bb_memory_search` hides `SUPERSEDED` by default, so contradictions surface in three
places:

1. **`CONFLICT_DETECTED` on a save** - names `conflicting_record_id`, `reason`,
   `lexical`, `count`.
2. **`CONFLICT_DETECTED` on a search** - two of the hits you were just shown contradict
   each other. Report-only; no hit is withheld.
3. **By hand** - two `PROVEN` records disagree, or memory contradicts the code you read.

Procedure:

1. `bb_memory_search` with `include_superseded: true` to see both sides of a chain.
2. `bb_memory_get` each `id` and read the bodies. **Titles alone are not evidence of a
   conflict** - two records can share a title and disagree.
3. Decide which side is current from real evidence taken at the surface where the
   capability actually works, not from which record is newer.

The detector is deliberately conservative: it fires only on a fixed vocabulary of
opposing markers (`enabled`/`disabled`, `required`/`optional`,
`deprecated`/`not deprecated`, a version mismatch) plus high text overlap. **A clean
scan is not a clean store.**

## Superseding

History is never edited in place and `status: SUPERSEDED` is never supplied by you.

1. `bb_memory_get` the old record to confirm what it said.
2. `bb_memory_save` the new state with `supersedes` set to that old `id`, stating the
   new value plainly.
3. The old record becomes `SUPERSEDED`, leaves default search results, and stays fully
   readable via `bb_memory_get` or search with `include_superseded: true`.

- `supersedes` takes one `id` per call. Supersede only records you checked.
- A superseded `PROVEN` record cannot be replaced by an unevidenced one; supply
  `evidence` and `meta.evidence_kind` for the replacement.
- Write what changed and why: `"Python 3.13, superseding 3.11 which could not resolve X"`.
- `supersedes` is resolved **before** any similarity check. `SUPERSEDE` means your
  target was live; `CREATED` with reason `supersedes_target_unproven` means the tool
  could not confirm the target exists - **check the id** rather than assuming it
  superseded anything.

## Stale records

**Nothing is deleted for being old and no status changes with age.** A stale record is
still correct-as-recorded; it just ranks lower.

A hit carries `stability` as a field, and its freshness band (`recent`/`aging`/`stale`)
inside the `FRESHNESS:` explain marker. A stale `volatile` record - a version, a config,
a workaround, runtime behaviour - is the one worth acting on, because that class
half-decays in about a week. Check it against reality and supersede it if out of date. A
record that is merely old and still true needs no action; do not churn history.

## Duplicates and near-duplicates

Search suppresses near-duplicates at ranking time: a hit sharing a folded title or body
with a higher-ranked hit takes a small score penalty, so both appear but only once near
the top. That is a **ranking behaviour, not storage deduplication** - both rows remain
and both stay readable.

On the write path, `bb_memory_save` returns `UNCHANGED` with `dedup_match_id` when a
canonical record already carries the claim. **Do not save it again**; read the matched
record.

To consolidate two stored records saying the same thing: keep the better one, supersede
the other with it, and say in the body why that one is canonical. Delete neither.

## Broken chains and dangling pointers

**Know what the server cannot check.** It maintains supersede integrity by construction
on the write path and refuses an operation that would break a chain, but **there is no
tool that enumerates dangling pointers, detects cycles, or names the canonical head of a
lineage.** You cannot ask it to audit a chain, and a passing search is not a chain audit.

Read-only checks you can do yourself:

1. Search with `include_superseded: true`. A broken chain shows as a record claiming to
   supersede something you cannot find, or a `SUPERSEDED` record whose successor is
   missing.
2. `bb_memory_get` each `id` in the chain and read `supersedes` / `superseded_by`.
3. If a pointer names a non-existent `id`, or a chain loops, **report it to the user.**
   Do not repair it by superseding records to make the picture look tidy - that destroys
   the evidence of the breakage.

## The rule that matters

`SUPERSEDED` is not destroyed; it stays retrievable on demand and is the only surviving
record of why the current state exists. `CONTESTED` is a retracted or unresolved
claim, and `ARCHIVED` is retained history that should not compete with current
results. Use `memory_search` with `include_history: true` when history is the
question. Never rewrite a past decision out of existence - keep the old value
and add the new one on top of it.

Maintenance is a search, not a purge: resolve the real conflicts with evidence and leave
everything else alone. Never delete a record to make search look clean. A missing record
is indistinguishable from a decision that was never made, and that ambiguity is charged
to the next task that needed the answer.

## Lifecycle operations

Use `memory_lifecycle` only when the transition has a clear reason:

- **reinforce** adds an independent provenance entry. Repetition alone does not promote `records.status` to `PROVEN`.
- **supersede** replaces an explicitly checked current assertion. Keep the same project and kind, provide fresh evidence when the target is `PROVEN`, and inspect the resulting `SUPERSEDES` link.
- **retract** marks an assertion `CONTESTED` and records why. Use it for an error or unresolved contradiction, not as a synonym for ordinary archiving.
- **archive** removes an obsolete or no-longer-current row from ordinary retrieval while preserving it for history.
- **merge** is safe only for folded-identical title and body in the same scope. Similar wording is insufficient; conflicting conditions, time ranges, or provenance require separate records. The operation keeps the duplicate row, provenance, and links for audit.

Do not call a lifecycle operation after every task. If a fact is temporary,
already present, speculative, or unsupported, do not create another memory.

## Read-only maintenance audit

For a deterministic local integrity review, use `npm.cmd run memory:maintenance --
--db PATH`. The path must be explicit. The command opens SQLite read-only,
refuses an incomplete WAL sidecar pair, does not migrate or write, and emits
findings plus non-applying recommendations. Run `npm.cmd run
memory:maintenance:lab` only for its temporary fixture corpus. Standard reports
omit memory bodies and provenance references; use `--include-excerpts` only when
the local report is intentionally sensitive. Treat `High` as a contract/integrity
finding, `Medium` as a strong review candidate, and `Low` as a weak heuristic signal.
