# BlackBirdDB local-first architecture

The supported deployment is local and host-independent at the MCP boundary:

```text
OpenCode plugin or Codex -> local MCP stdio -> BlackBirdDB -> SQLite/FTS5
                                                         -> retrieval/ranking/budget
                                                         -> freshness/provenance/evidence
                                                         -> dedup/conflict/lifecycle/snapshots
```

The repository-local `.opencode/opencode.jsonc` starts `src/mcp/server.ts`
without a network dependency and configures the OpenCode plugin directory
`../src/plugin` (resolved relative to `.opencode`). OpenCode's `context` policy
hook and optional compaction hook remain host-specific. Codex can start the same
MCP entry point directly with Node.js over stdio; see
[`CODEX-INTEGRATION.md`](CODEX-INTEGRATION.md). Both clients use the same local
SQLite store and the five memory tools: `memory_search`, `memory_get`,
`memory_save`, `memory_snapshot`, and `memory_lifecycle`.
Code navigation is a separate `codebase_map` tool with an explicitly selected project root.

Memory CRUD, retrieval, context assembly, and snapshots work without a remote
node, VPS, inference service, TencentDB, or MySQL. A remote inference provider
used by OpenCode is outside this local storage boundary.

## L3/context behaviour

The normal OpenCode v2 `context` hook inserts a small, idempotent
`[blackbirddb-policy]` instruction into the system context. When the opt-in
Context Bridge is enabled (`BLACKBIRD_CONTEXT_BRIDGE=true` or the equivalent
plugin option), that same supported hook also reads the existing BBDB
`retrieve` pipeline through a bounded, read-only worker and inserts a compact
reference block for the current request. Retrieval keeps the resolved project
and global scope, existing status/lifecycle and supersede rules, provenance,
and character/token budgets; it does not inject all memories into every prompt.
Independently, when the opt-in compaction hook runs, it uses the same retrieval
pipeline for its separate bounded compaction context. The feature is disabled
by default and can be disabled by unsetting the flag or setting it to `false`.
If the host does not expose the hook, memory is unavailable, or a lookup times
out, the normal request continues unchanged and ordinary MCP tools remain
available; the plugin logs only a bounded diagnostic and does not claim that
context injection happened.

Memory is not skills: memory supplies project facts and prior decisions, while
the host's skill mechanism supplies procedures. The OpenCode policy hook and
Codex's `AGENTS.md`/Skill instructions encourage memory lookup only when history
could change non-trivial work, and require checking records against current
evidence.

## Persistence and snapshots

`memory_save` commits to the local SQLite file; reopening the MCP process with
the same `BLACKBIRD_DB` path preserves the record and makes it searchable.
`memory_snapshot` is the existing memory-document operation. The separate
database snapshot module uses SQLite `VACUUM INTO` for backup/recovery. These
two snapshot meanings are intentionally not conflated.

## Shared coordination

Multi-session coordination uses the existing `BLACKBIRD_DB` SQLite file.
`coordination_sessions` stores session lifecycle and agent presence,
`coordination_events` is the single cursor-ordered stream for legacy
lifecycle/task events and workspace discoveries, decisions, test results, and
conflicts, and `coordination_claims` plus `coordination_handoffs` store advisory
leases and versioned transfers. Linked worktrees share project identity for the
same subproject while records retain their root, branch, and revision. Migration
v11 creates these tables in the primary database; the coordination opener
requires that schema and never creates or migrates another file.

Codex `SessionStart` and `UserPromptSubmit` provide presence/task activation;
`PostToolUse` is optional and must be explicitly enabled by the installer.
There is no assumed `SessionEnd`, so presence expires by TTL. OpenCode uses its
host-specific event stream and directory filtering. Shared feed content is
bounded and marked untrusted. Private rows are available only through the
server-bound coordination session or the matching host hook session.
Maintenance CLI feed/decisions expose shared rows only because `--session` is
caller-supplied.

## Experience Brain policy

V14 stores Experience Brain policies, recommendations, Decision Traces,
outcomes, training links, and policy history in the primary `BLACKBIRD_DB`.
Recommendations and observed actions are stored separately: the Codex hook
records a recommendation at `UserPromptSubmit` and bounded tool/action
observations at `PostToolUse`. An observed action is not itself a verified
outcome. Policy training requires a uniquely linked trace, a sufficiently
reliable single-strategy attribution, and registered revision-current evidence.
Mixed or unknown strategy attribution is retained for diagnostics but is not
used as a direct strategy reward. The existing Experience Store remains
the source for codebase precedents, verified skills, and registered skill
evidence. Older Brain rows in an Experience Store are copied only by the
maintenance command `brain transfer`, which requires distinct, verified backups
of both databases and leaves the source rows intact.

AI Panic verification and independently linked, verified Procedural Skill
execution are eligible evidence sources. BAE uses the registered AI Panic
verification path; completion status or a zero exit code alone is not reward.
Causal Investigation observations, Error Memory verified-fix labels, Codebase
Experience feedback, and shared coordination events may provide context or
corroboration but are not standalone rewards. Shared coordination actions
require exact actor and trace linkage to registered evidence; `DISCOVERY`,
`FOCUS_CHANGED`, and `FILE_TOUCHED` are excluded. Outcomes are deduplicated by
source, scoped Policy updates retain version history and bounded adjustments,
and recorded versions support rollback. Global Policy inspection omits
project-specific trace details; select `PROJECT` scope to inspect those.

## Memory lifecycle

Lifecycle state is stored in the existing v3 side tables rather than by
rewriting `records`: `record_meta.lifecycle_status` controls current retrieval,
`record_provenance` records reinforcing evidence and transition reasons, and
`record_links` retains `SUPERSEDES`, `CONTRADICTS`, `DUPLICATES`, and related
edges. `memory_lifecycle` supports reinforce, supersede, retract, merge, and
archive. None of these operations physically deletes a record. Ordinary search
uses active rows; `memory_search` with `include_history: true` is the explicit
path for archived, contested, expired, and superseded history. Merge requires
folded-identical content in one project and keeps both source and canonical
rows. The model still decides what knowledge to write; BBDB does not infer
memories from a complete conversation.

## Skills

Skills are loaded through each host's skill mechanism. Codex uses the project
Skill in `.agents/skills/blackbirddb-memory`; install it in the user-level skill
directory for access from other projects. BlackBirdDB does not copy Skills into
SQLite or inject full Skill files into every prompt. A missing Skill is reported
as unavailable; the model must continue without pretending it loaded one.

## Safety

Run explicit migrations before opening an older database. Keep backups outside
the live database path and stop the MCP process before replacing/restoring the
file. Optional SQLite-to-SQLite sync code exists for compatibility but is not
imported or started by the local MCP path.
