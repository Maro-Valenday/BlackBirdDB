# MCP diagnostics runner

`node scripts/mcp-diagnostics.ts --mode <mode> --json` runs bounded checks against the existing BBDB MCP server seam.

Modes:

- `static` compares `listTools()` with `docs/bbdb-mcp-contract.json` and fails on semantic drift.
- `isolated` creates and migrates a disposable SQLite database, then exercises the real stdio JSON-RPC dispatch path.
- `security` runs the isolated checks and uses only disposable `memory_save`/`memory_search` fixture calls plus a bounded local coordination event probe (published through the existing `ai_panic` coordination operation surface) to prove project/session isolation; no configured production database or production mutation is used.
- `inspector` runs three external Inspector protocol probes when an explicit command is configured: `tools/list`, a safe `engineering_invariants` call and an expected unknown-tool error. It never installs packages or contacts a server implicitly.
- `full` runs static, isolated and the optional Inspector protocol checks sequentially.

The default is `full`. Output is machine-readable JSON when `--json` is supplied. Payloads, prompts, tool arguments and tool results are intentionally omitted; only bounded statuses, counts, error categories and safe trace IDs are emitted. A non-zero exit code means a check failed. Missing Inspector command configuration is reported as `NOT_MEASURED` and does not fail the run.

Set an explicit pinned command template for a live Inspector run:

```powershell
$env:BBDB_MCP_INSPECTOR_COMMAND = 'npx --yes @modelcontextprotocol/inspector@2.17.0 --cli --format json --quiet --method {method} {tool_flag} {tool_args_flags} node {server}'
node scripts/mcp-diagnostics.ts --mode inspector --json
```

Supported substitutions are `{method}`, `{tool}`, `{tool_args}`, `{tool_flag}`, `{tool_args_flags}`, `{server}`, `{root}` and `{db}`. Operation-specific command variables are available as `BBDB_MCP_INSPECTOR_TOOLS_LIST_COMMAND`, `BBDB_MCP_INSPECTOR_SAFE_TOOL_CALL_COMMAND` and `BBDB_MCP_INSPECTOR_ERROR_COMMAND`. The runner parses JSON from stdout or stderr, accepts the expected non-zero exit for the synthetic unknown-tool error, and records no raw output.

The runner uses only temporary files under the operating system temporary directory. It does not start a production server, alter package dependencies, invoke production mutating or external-action tools, or touch the configured BBDB database. Security/full fixture mode may call `memory_save` and `memory_search` only against disposable databases.

Static and full reports include a bounded `contract.tool_diagnostic_manifest` for every registered tool. It records intrinsic risk classification, schema presence, safe test strategy, tested status, execution context and a sanitized skip reason. The public `coordination` tool is explicitly `SKIPPED/NONE` because it does not declare `event_publish` or `event_feed`; the private-session probe is reported separately and targets the existing `ai_panic` internal coordination surface. The `protocol.capability_surface` check records the actual stdio transport, supported protocol versions, tools capability, and `NOT_APPLICABLE` status for resources/prompts, which are not declared by the current server. Security/full runs use two project scopes in one disposable database and two trusted sessions in a same-project private event probe; the `ai_panic` tool itself remains classified `EXTERNAL_ACTION` and skipped for external dispatch.

## Current benchmark

`node scripts/mcp-diagnostics-benchmark.ts` runs five OFF/static/isolated repetitions and three Inspector repetitions, then writes `benchmark-20261204.json`. The current Windows run used Node `v24.20.0`:

| Mode | Median | Range | Result |
|---|---:|---:|---|
| OFF (`node -e void 0`) | 26.443 ms | 25.925-27.249 ms | exit 0 |
| Static | 1032.384 ms | 994.726-1064.922 ms | 3 PASS, cleanup PASS |
| Isolated | 1012.377 ms | 959.344-1052.496 ms | 11 PASS, cleanup PASS |
| Inspector | 7365.273 ms | 7276.003-8278.998 ms | 5 PASS, cleanup PASS |

These are diagnostic-run wall times including child startup, migration and Inspector CLI startup. They are not MCP request latency or production overhead measurements. CPU/RAM counters and production endpoint load remain `NOT_MEASURED`.
