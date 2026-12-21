# BlackBirdDB FTS 5 v23

> **Status: stable legacy release.** This repository preserves the mature SQLite FTS5 implementation. It is no longer the current development line.
>
> **Current development:** BlackBirdDB development has moved to a separate Rust-based implementation. This repository does not contain that Rust implementation; it remains the reference for the older, stable FTS5 line.
>
> **Versioning note:** “FTS 5 v23” is the edition/release label, not the SQLite schema number. The source in this repository currently declares `SCHEMA_VERSION = 23` in `src/core/store.ts`; the npm package version remains independently tracked as `0.3.0`.

## ❤️ Support BBDB

Enjoying BlackBirdDB? Support its development!

- 💜 [Support on Boosty](https://boosty.to/n1cklann_st)
- 💛 [Donate via DonationAlerts](https://www.donationalerts.com/r/n1cklann)

Every contribution helps keep BBDB development moving forward.

# BlackBirdDB

BlackBirdDB is a local first SQLite memory and coordination store exposed through an MCP server. It keeps records, searchable indexes, snapshots, provenance, evidence and lifecycle state in one project database. The repository is source code for GitHub; it is not an npm package.

## Requirements

- Node.js 24 or newer. The project uses the built in `node:sqlite` runtime.
- npm (the lockfile uses lockfile version 3).
- No regular runtime dependencies are required. `@openai/codex-sdk` is optional and is used only by the related Codex integrations.

## Install

```sh
git clone <your-repository-url>
cd BlackBirdDB
npm ci
```

The package is marked `private` because this repository is not configured for npm publication.

## Run

Start the MCP server over standard input/output:

```sh
npm run lite
# equivalent:
node ./src/mcp/server.ts
```

The server speaks newline delimited JSON-RPC. Keep protocol output on stdout; diagnostics belong on stderr. It implements MCP `initialize`, `ping`, `tools/list` and `tools/call`.

Run the migration CLI when opening an older database:

```sh
node scripts/migrate.ts --db ./data/blackbird.db --backup ./backups/blackbird-before-migration.db --json
```

The backup path is required for an apply and must be a new path. Use `--dry-run` to inspect a migration without writing. Stop the MCP process before replacing or restoring a database.

Other maintained entry points include `npm run census`, `npm run probe`, `npm run ui`, `npm run memory:observability`, `npm run memory:maintenance`, the foundation health/evaluation commands, and migration preflight. Experimental lab, BAE and proxy commands are kept out of this release candidate until their complete dependency closure is reviewed.

## MCP clients

A client can launch the server with the repository relative command:

```json
{
  "mcpServers": {
    "blackbirddb": {
      "command": "node",
      "args": ["./src/mcp/server.ts"],
      "cwd": "/path/to/BlackBirdDB"
    }
  }
}
```

On Windows use the equivalent absolute `cwd` or run the command from the repository root. The checked in OpenCode configuration under `.opencode/` uses the same local entry point.

The server exposes memory tools:

- `memory_search`, `memory_get`, `memory_save`, `memory_snapshot`
- `memory_lifecycle` for reinforce, supersede, retract, merge and archive operations

Additional MCP tools cover code navigation (`codebase_map`), error memory, engineering invariants, codebase experience, AI Panic and coordination. Their schemas are the source of truth.

## Optional Codex hooks

The release includes portable hook entry points for Codex hosts. They accept the host event as JSON on stdin and write the hook response to stdout:

```sh
node scripts/codex-context-hook.ts --event UserPromptSubmit
node scripts/codex-context-hook.ts --event SessionStart
node scripts/codex-context-hook.ts --event PostToolUse
node scripts/codex-coordination-hook.ts --event SessionStart
```

The hooks use the configured `BLACKBIRD_DB` and the session identity supplied by the host. The coordination hook requires the event session identity to match `CODEX_SESSION_ID` before it accesses private coordination state. Codex host configuration remains local to the user; this repository does not install or overwrite a user's Codex configuration. See [Codex integration](docs/CODEX-INTEGRATION.md) for the MCP setup and behavior.

## Configuration

The database path is read from `BLACKBIRD_DB`. If it is unset, the store resolves `./data/blackbird.db` from the current working directory.

The project name used for scoped memory is supplied by `BLACKBIRD_PROJECT` or by the host integration. The plugin also supports opt in, bounded context and compaction settings such as:

- `BLACKBIRD_CONTEXT_BRIDGE`
- `BLACKBIRD_CONTEXT_MAX_RECORDS`
- `BLACKBIRD_CONTEXT_MAX_TOKENS`
- `BLACKBIRD_CONTEXT_TIMEOUT_MS`
- `BLACKBIRD_COMPACTION`
- `BLACKBIRD_COMPACTION_RECORDS`
- `BBDB_MEMORY_RUNTIME`
- `BBDB_MEMORY_RUNTIME_CODEX`
- `BBDB_MEMORY_RUNTIME_OPENCODE`

These features are disabled unless explicitly enabled. Do not put credentials in the repository. Start from `.env.example` when present and provide secrets through the host environment or a local untracked `.env` file.

## Storage, search and memory

The core store is SQLite with FTS5 search. Migrations create and upgrade the schema; the current schema version is defined by `src/core/store.ts`. Retrieval combines the existing ranking, freshness, provenance, evidence and lifecycle rules. Records are retained when superseded, retracted or archived and can be inspected through explicit history queries.

Snapshots have two meanings:

- `memory_snapshot` stores a bounded memory document.
- The database snapshot module uses SQLite `VACUUM INTO` for backup and recovery.

The local MCP path does not require a remote database, VPS, inference service, TencentDB or MySQL. The SQLite to SQLite sync material described in `docs/DISTRIBUTED-CONTRACT.md` is optional compatibility work and is not started by `npm run lite`.

## Tests

`npm test` runs the public, reproducible Node test profile in an isolated temporary environment and database:

```sh
npm test
```

Every Node test file in this release is assigned exactly once in [`tests/test-profiles.json`](tests/test-profiles.json). The profile runner checks that assignment against the files in `tests/`, so new suites cannot disappear from the release gates.

Optional integrations and the complete profile are explicit:

```sh
npm run test:integration
npm run test:all
```

The integration profile checks its prerequisites before running. It names every blocked suite and missing prerequisite; `test:all` also returns a nonzero status when a suite cannot run. This release does not include the REVIEW-only BAE and laboratory entry points, and the candidate is not a Git checkout, so their integration suites are reported as blocked. No test file is silently omitted.

For a focused local run:

```sh
node --test --test-concurrency=2 \
  tests/store.test.ts tests/mcp.test.ts tests/migration-safety.test.ts \
  tests/plugin.test.ts tests/ranking.test.ts
```

The isolated runner prevents tests from writing to the checkout's primary database and filters host credentials and paths. Test results still depend on the supported Node version and platform; inspect the command output before treating a run as a release gate.

## Operational CLI commands

The following npm scripts are included for operators. `foundation:eval` remains a synthetic developer evaluation tool and is not exposed as a public npm script.

- `npm run runtime-trace:prune -- --db ./.tmp/disposable.sqlite --confirm --disposable` prunes disposable runtime and memory telemetry. It requires explicit confirmation and a database under the OS temporary directory, this checkout's `.tmp`, or the directory configured by `BBDB_WORKSPACE_TMP_ROOT`. Never point it at a live database.
- `npm run foundation:health -- --json` reports health. Optional inputs include `--db`, `--map-root`, `--map-cache`, `--telemetry`, `--experience`, `--ai-panic`, and `--evaluation`.
- `npm run foundation:maintenance-apply -- --root <project> --path <relative-file> --before-file <before> --after-file <after>` previews a maintenance patch. Applying it requires `--apply` and `--confirm` with the exact token printed by the preview.
- `npm run migration:preflight -- --scope disposable --db <database> --backup <future-backup-path> --json` performs a preflight only. It does not create the backup or run a migration; live writer, worker, and lease state are reported as not measured by this CLI.
## Repository structure

```text
src/core/       SQLite store, migrations, retrieval, ranking, evidence and lifecycle
src/mcp/        MCP JSON-RPC server and tool schemas/dispatch
src/plugin/     OpenCode snapshot/context plugin and configuration
src/cluster/    Cluster and coordination support
scripts/        CLI, migration, test isolation, diagnostics and lab entry points
tests/          Node test runner suites and fixtures
docs/           Architecture, migration, safety and integration notes
.opencode/      Repository local OpenCode configuration
```

Useful documentation:

- [Local architecture](docs/LOCAL-ARCHITECTURE.md)
- [Migration safety](docs/MIGRATION-SAFETY.md)
- [Migration guide](MIGRATION.md)
- [MCP contract](docs/BBDB-MCP-CONTRACT.md)
- [Codex integration](docs/CODEX-INTEGRATION.md)

Before the first public commit, review the complete Git status and explicitly stage only source, tests, fixtures and documentation intended for publication. Runtime databases, logs, temporary harnesses, backups and local configuration must remain outside the commit.
Backup artifacts and historical reports from the source checkout require an explicit owner decision before staging; ignore rules do not remove files that Git already tracks.

## License and security

BlackBirdDB is released under the [GNU General Public License, version 3 only](LICENSE), SPDX identifier `GPL-3.0-only`.
The repository remains `private` in `package.json` because GitHub publication does not publish an npm package.

Contribution steps are in [CONTRIBUTING.md](CONTRIBUTING.md). Security reports should use GitHub's private vulnerability reporting after it is enabled for the repository.


