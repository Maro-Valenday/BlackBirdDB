# Codex Integration

For the Codex hook entry points included in this release, see the
[README hook setup](../README.md#optional-codex-hooks).

BlackBirdDB can run directly as a local Codex MCP server. OpenCode is not in this request path:

```text
Codex -> node src/mcp/server.ts (MCP stdio) -> SQLite/FTS5
```

Requirements: Codex CLI and Node.js 24 or later. The server entry point is the existing `src/mcp/server.ts`; no additional package is required.

The MCP protocol names include `memory_search`, `memory_get`, `memory_save`, `memory_snapshot`, `memory_lifecycle`, `codebase_map`, `error_memory`, `engineering_invariants`, `codebase_experience`, `ai_panic`, and `coordination`. Codex CLI reports the server as `bb` separately from the tool name. The `bb_` aliases used by OpenCode are not names registered by this MCP server.

`codebase_map` is separate from memory. Each call must pass an absolute `root` for the repository being analyzed, or the server process may have an absolute `BBDB_CODEBASE_ROOT` configured. It never assumes that the BBDB checkout or server working directory is the target project. See [BBDB-MCP-CONTRACT.md](BBDB-MCP-CONTRACT.md) for operation details.

Coordination Core, Experience Brain policy, Codebase Experience and AI Panic
use the primary `BLACKBIRD_DB` in the supported Lite/MCP path. Every BBDB tool
requires the primary database to match `SCHEMA_VERSION` from
`src/core/store.ts` (currently V23); the opener fails closed when it is behind
or required tables are unavailable. The V19 migration created the unified
Experience, AI Panic, context, evidence, skill and causal-investigation tables;
later migrations advance the schema. Ordinary runtime does not run DDL. Set `primarySubsystemStores: false` or
`BBDB_LEGACY_SIDECAR_STORES=true` only for explicit legacy sidecar
compatibility. See [BBDB-MCP-CONTRACT.md](BBDB-MCP-CONTRACT.md) for the
coordination contract and limits.

Experience Brain uses the same primary database and existing Experience
Store. Its MCP operations are `brain_recommend`, `brain_observe`,
`brain_outcome`, `brain_policy`, and `brain_rollback`; the Codex hook can also
register recommendations on `UserPromptSubmit` and bounded action observations
on `PostToolUse`. `PostToolUse` must be enabled explicitly as described below.
Observations do not by themselves complete an outcome or train Policy. A
verified, revision-linked result must be registered, and attribution must
identify one actual strategy with `EXPLICIT` or `OBSERVED` evidence at
`HIGH` or `MEDIUM` confidence. Mixed, unknown, weakly attributed, unverified,
or duplicate outcomes do not update Policy. Use `brain_policy` to inspect
Decision Trace and learning diagnostics, and `brain_rollback` to restore a
recorded policy version. See [`BBDB-MCP-CONTRACT.md`](BBDB-MCP-CONTRACT.md).

When a checkout adds a schema version, migrate each active primary database to
the latest supported version before resuming normal BBDB work. Use a new backup
path and verify the migration result and database integrity:

```powershell
node scripts/migrate.ts --db PATH --backup NEW_BACKUP_PATH --json
```

The current release requires schema V23. The migration command applies the
ordered migrations from the database's recorded version to the version
supported by this checkout.

If migration or verification fails, stop BBDB operations that depend on that
database and report the database as blocked. MCP startup, hooks, plugins, and
ordinary store opens never perform migrations automatically.

## Register the server

In PowerShell, use the absolute path to the BBDB checkout and its existing database:

```powershell
$bbdb = "C:\path\to\BlackBirdDB"
codex mcp add bb --env "BLACKBIRD_DB=$bbdb\data\blackbird.db" -- node "$bbdb\src\mcp\server.ts"
```

Sessions using the same primary database and canonical project identity share
coordination. If the current schema is unavailable, coordination operations fail
closed and ask for the normal migration. MCP coordination ownership is bound to
the stdio server process; request metadata is not used to authorize private rows.

At stdio startup, BBDB uses a valid `CODEX_SESSION_ID` inherited from the Codex
process as the coordination session identity. If that variable is absent, blank,
or invalid, BBDB creates a random ID for that server process. Hosts that do not
provide `CODEX_SESSION_ID` therefore get a process-scoped identity, not a stable
identity across server restarts. A request's `_meta` session value is
caller-supplied attribution only and never authorizes access to private
coordination rows. The Codex-hook and MCP handoff regression, including a real
stdio child-process check, passed for this behavior; this describes BBDB's
implementation and observed tests, not an undocumented guarantee of Codex.

The Codex hook entrypoint applies a stricter guard: it reads or updates no hook
state and builds no context unless the hook input `session_id` exactly matches
a valid, non-empty `CODEX_SESSION_ID` inherited by that process. If the
environment value is missing, invalid, or mismatched, it returns `{}` and does
not access hook state. The random stdio fallback above does not weaken this
hook check. A temporary-database child-process regression confirmed that a
forged session ID could not read another session's `SESSION_PRIVATE` discovery,
while the matching host ID could.

The release includes the Codex hook entry points, but does not include a host
configuration installer. Configure the optional events in the user's local
Codex configuration and point them at these repository-relative commands:

```text
node scripts/codex-context-hook.ts --event UserPromptSubmit
node scripts/codex-context-hook.ts --event SessionStart
node scripts/codex-context-hook.ts --event PostToolUse
node scripts/codex-coordination-hook.ts --event SessionStart
```

`PostToolUse` remains opt-in. Verify the active Codex configuration after
changing it and start a new Codex session to load changed hooks or MCP tools.
`SessionEnd` is not installed; presence becomes stale through the configured
TTL when activity stops.

Do not set a fixed `BLACKBIRD_PROJECT` for a global Codex registration. With that variable unset, BBDB derives the project from the server process working directory. Set it only for an intentionally fixed project binding. The Codex CLI stores this entry in `%USERPROFILE%\.codex\config.toml`; `codex mcp list` and `codex mcp get bb` show the registered configuration. Do not add a second `bb` entry if it is already present.

Global Codex instructions and skills are user-managed configuration and are not
copied or overwritten by this release.

## Verify

Start a new Codex session after changing MCP or Skill files. Confirm `codex mcp list` includes `bb`, then ask Codex to make one targeted `memory_search` call. For end-to-end testing, use a temporary SQLite file and a unique query or record; never write test data to the working database.

Codex MCP calls follow the active approval policy. In non-interactive runs, a `never` approval policy can reject MCP calls; keep normal approval checks enabled and approve memory operations according to the user's configured policy.

The process accepts MCP JSON-RPC on stdin/stdout, emits diagnostics on stderr, and closes SQLite on stdin EOF or a termination signal. It does not migrate a database at startup; use the repository migration command deliberately before connecting a database that is behind the checkout's latest version. See [BBDB-MCP-CONTRACT.md](BBDB-MCP-CONTRACT.md) for exact schemas and error behavior.
