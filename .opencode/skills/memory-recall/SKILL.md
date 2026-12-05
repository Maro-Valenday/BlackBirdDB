---
name: Memory Recall
description: Use when the user refers to earlier work, past decisions or known failures, or "what we did last time", and before repeating a fix that may be done. Covers when searching pays off, choosing project/global/both scope, reading a ranked result, and what a zero-hit means.
---

Principle: one compact query, then decide. Recall is a lookup, not an exploration.

Tool names below carry the `bb_` prefix from the MCP server named `bb` in `opencode.json`; OpenCode V2 exposes every MCP tool as `<server>_<tool>`.

**BlackBirdDB does not guarantee secret redaction.** Nothing you search is filtered,
and what you read back can contain anything that was ever saved. Do not paste a
credential into a query expecting it to be scrubbed.

## Search when

- The user refers to earlier work, past decisions, or a previous attempt.
- You are about to repeat something that may already be done or already failed.
- You need a project constraint, a convention, or a known failure pattern that is not written in the code you can read.
- You are resuming a task in a project whose history is not in this conversation.

## Do not search when

- The answer is in the working tree, or in a file you are open right now. Reading it is authoritative.
- The user can answer in one line. Ask them.
- You need current live state, a running process, a port, this session. Memory is written history and can be stale.

## Forming the query

`bb_memory_search` matches short text. Pass keywords, not a sentence.

- Bad: `"Can you tell me what the problem with the parser was last time and how it got fixed?"`
- Good: `"parser tokenization fix"`

Two to six keywords. Names, file paths, and exact error strings beat abstractions. One
topic per call. Use `kind` when you know it: one of `fact`, `decision`,
`constraint`, `failure`, `fix`, `snapshot`.

## Choosing scope - do not search global every time

Scope is `project` (the default), `global`, or `both`. **Running a global search on
every query is the failure mode this section exists to prevent.** Decide first:

- **Purely about this project** -> `scope: "project"`. Nothing global will answer
  "why does *this* module do X".
- **Genuinely cross-project or general**, OpenCode doctrine, a universal engineering
  rule, a host quirk that recurs, memory policy itself -> `scope: "both"`. This searches
  the project **and** `OpenCode-Global` in one call and ranks them together.
- **The user explicitly asks about global knowledge** -> `scope: "global"`, or `both`
  if the project may also hold relevant specifics.

Under `both`, every hit is labelled `PROJECT` or `GLOBAL`. Keep that label when you
report it: a global rule applies everywhere, a project rule does **not** generalise.
Never restate a project rule as a universal one.

A `snapshot` record is the state of one session at one moment. It is not knowledge and
must not be treated as a rule.

## Reading a ranked result

Results are **ranked**, not raw text matches. A hit carries the **seven v1 keys first,
byte-identical** - `id`, `kind`, `title`, `status`, `project`, `updated_at`, `excerpt` -
then **four additive 2.0 keys**:

- `relevance` - `high` / `medium` / `low`.
- `source_scope` - `PROJECT` or `GLOBAL`.
- `stability` - the *stored* class that freshness was computed FROM.
- `explain[]` - five markers: `MATCH:`, `SCOPE:`, `STATUS:`, `EVIDENCE:`, `FRESHNESS:`.
  These tell you *why* it matched. Read them when two hits are ordered surprisingly.

**There is no `score` field and no `freshness` field on a hit.** Freshness reaches you
only inside the `FRESHNESS:` marker, and the numeric score and the ten-factor
decomposition stay internal - not context you should be paying for.

`excerpt` is at most 200 characters and **bodies are never in search results.** Call
`bb_memory_get` with one specific `id` for the one or two records you will actually use.

For a selection-only lookup where the exact update timestamp is not needed, pass
`view: "compact"`. It removes only `updated_at`; all fields needed to choose a
record (`kind`, `status`, project scope, relevance, stability, excerpt and explain
markers) remain. Keep the default `view: "full"` when chronology matters, or use
`bb_memory_get` for the exact stored record. If the body, provenance or exact
timestamp is needed, call `bb_memory_get` once for the selected id; do not repeat
the same get without a write or a reason to refresh.

**`SUPERSEDED` never appears in an ordinary result.** Retired records are filtered out
unless you pass `include_superseded: true`. `ARCHIVED`, `CONTESTED`, and `EXPIRED`
are also excluded from ordinary retrieval. Pass `include_history: true` when the
question is about history, prior decisions, or unresolved contradictions. History
mode changes only the read filter; it never edits memory.

## Keep context small

- `limit` defaults to 5 and caps at 20. Raise it only when 5 was genuinely not enough.
- **`max_chars` (default 4000) is usually what shortens the result, not `limit`.** Fewer
  hits than you expected is the budget working. Pass a larger `max_chars` if you truly
  need more, or narrow the query.
- `truncated: true` means more records matched than were returned.
- `pool_size` (default 40, clamped to 20-50) is a candidate-pool knob. Leave it alone
  unless you are debugging a surprising result.

## Zero hits: inspect before you conclude

An empty result is a finding, not a failure - but **it is not evidence that memory never
knew something.** Read `no_hit`:

| `no_hit_code` | what it means |
|---|---|
| `NO_MATCH_IN_PROJECT` | nothing in the project scope matched |
| `NO_MATCH_IN_GLOBAL` | nothing in `OpenCode-Global` matched |
| `NO_CURRENT_MATCH` | searched both; no *current* record matched |

Only the first two let you talk about a scope. `NO_CURRENT_MATCH` is a weaker claim.

Before concluding "nothing is stored":

1. **Check the scope.** A miss in `project` says nothing about `global`, and the default
   is `project`. If the question was general, re-run with `both`.
2. **One rephrasing with different keywords is the limit.** Then stop. A repeated
   identical search after a valid empty result does not add evidence.
3. **Do not raise `limit` to force matches to appear**, and do not broaden into
   snapshots.
4. **Do not read silence as safety, correctness, or a decision nobody made.** Say that
   memory holds nothing on it in the scope you searched, then check the code or ask.
5. A record filed under the wrong project is invisible and reads exactly like one that
   was never written. If you are certain something was saved and it returns nothing,
   suspect scope before concluding it was lost.

If the search found nothing but you just learned something durable, that is a
`bb_memory_save` question, not a reason to search again.
