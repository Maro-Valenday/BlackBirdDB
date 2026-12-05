# BlackBirdDB MCP Contract

This document describes the public MCP interface implemented by `src/mcp/server.ts` and `src/mcp/tools.ts`. The protocol tool names are `memory_search`, `memory_get`, `memory_save`, `memory_snapshot`, `memory_lifecycle`, `codebase_map`, `error_memory`, `engineering_invariants`, `codebase_experience`, `ai_panic`, and `coordination`; MCP clients may qualify them with the configured server name. The schema in `tools/list` is authoritative.

## Process and storage

Run the server as a standalone Node.js process (Node.js 24 or later):

```powershell
node C:\path\to\BlackBirdDB\src\mcp\server.ts
```

It speaks newline-delimited JSON-RPC 2.0 MCP over stdin/stdout. Diagnostics go to stderr. Each store opens lazily when its tool needs it. Memory and the default Experience/AI Panic subsystem stores use the SQLite file named by `BLACKBIRD_DB`; the server does not run migrations or DDL on startup. Apply the current schema explicitly with `node scripts/migrate.ts --db PATH --backup NEW_BACKUP_PATH --json` (V21 in this checkout). If `BLACKBIRD_DB` is unset, the path is `./data/blackbird.db` relative to the process working directory. Set `BLACKBIRD_PROJECT` to override the memory project label; otherwise the server uses the launch working-directory basename.

Memory session attribution is optional. The server reads a host label from the
supported `ai.opencode/sessionID` request metadata when supplied; it is never a
tool argument and is not an authorization identity. The opt-in Coordination
Core first uses a server-bound ID from `CODEX_SESSION_ID` or its adapter, then
falls back to a valid `ai.opencode/sessionID` transport value. That fallback is
an attribution label, not evidence that the session performed claimed work.
Tool arguments cannot choose the owner. When neither source supplies an ID,
writes return `UNATTRIBUTED` without registering a session or inventing an ID.
Legacy AI Panic coordination keeps its existing server-bound identity behavior.
The metadata fallback assumes the ID was attached by a trusted local MCP host.
The stdio entrypoint trusts its local host transport; embedded `createServer`
adapters reject metadata identity by default and must opt in only when their
transport authenticates the metadata. V1 does not authenticate arbitrary
caller-supplied `_meta` values.

`BLACKBIRD_DB` is the primary SQLite database for durable memory, Experience,
AI Panic, causal investigation state and (when the primary coordination schema
is available) Coordination.
The supported path requires V21 and fails closed when required tables are
missing. Set `BBDB_LEGACY_SIDECAR_STORES=true` or the corresponding
`primarySubsystemStores: false` embedder option only to select legacy subsystem
sidecars. Coordination can explicitly select the legacy
`BLACKBIRD_COORDINATION_DB` plane with `BBDB_COORDINATION_USE_PRIMARY=false`;
when unset, the Codex adapter probes the primary and falls back only when it is
unavailable or not coordination-capable. No runtime path migrates or creates
the primary schema. Project identity is derived from canonical root and Git
repository identity when available; `BLACKBIRD_PROJECT` is a display label,
not proof of the root.

The local store uses SQLite and FTS5. Retrieval applies the existing ranking, freshness, provenance, supersede, conflict, and context-budget rules. The server has no required OpenCode plugin or HTTP service.

## Tools

All tool schemas reject undeclared properties. Validation and storage failures return a tool result with `isError: true`; they do not masquerade as successful writes.

### `coordination`

This control plane registers sessions and declared tasks, reads bounded snapshots,
and publishes or reads append-only events by cursor. Unfiltered reads span
projects; a canonical `project_root` selects a project. A `project_id` alone is
not accepted as root identity, and a supplied root/project pair must match.
Shared presence, operational events, claims, conflicts, and handoffs remain
available through the existing `ai_panic` adapter over the primary database.
Their limits are defined in
[`COORDINATION-CORE-V1.md`](COORDINATION-CORE-V1.md).
MCP writes use the server-bound host session identity when present, then the
supported transport session metadata as an attribution fallback. Neither is
accepted as execution evidence, and the tool never accepts an owner identity as
a tool argument. Task updates remain scoped to the identified session and
derived project. The V1 API prepares SessionStart, UserPromptSubmit, and
PostToolUse integration, but does not install hooks, change global Codex
configuration, or inject context into every prompt.

### `memory_search`

Required: `query` (non-empty string).

Optional: `project` (non-empty string), `kind` (`fact`, `decision`, `constraint`, `failure`, `fix`, `snapshot`), `limit` (integer 1-20, default 5), `include_superseded` (boolean, default false), `include_history` (boolean, default false), `scope` (`project`, `global`, `both`, default `project`), `max_chars` (positive integer, default 4000), `max_tokens` (positive integer), `view` (`full` or `compact`, default `full`), and `pool_size` (integer 20-50, default 40). Boolean flags are type-checked; values such as the string `"true"` are refused with `ARG_INVALID`.

The result contains compact hits with IDs, titles, status, project, updated time, excerpts, and retrieval cues. Search excerpts are capped at 200 characters; record bodies are not included. Use `memory_get` for a selected hit. `scope: "both"` searches the selected project and global namespace, with project hits first. The global namespace is the existing project value `OpenCode-Global`; its spelling is a storage compatibility contract. `view: "compact"` is an opt-in selection view that omits only `updated_at`; it keeps `kind`, `status`, scope, relevance, stability, excerpt and explain markers. The default `view: "full"` remains unchanged, and exact timestamps are available from `memory_get`.

By default, retrieval includes only rows with active lifecycle metadata (or rows from a pre-v3 database with no metadata row). `include_superseded` adds superseded rows. `include_history` is explicit history mode and also permits archived, contested, expired, and superseded rows. History mode never changes the stored records.

### `memory_get`

Required: `id` (non-empty string) returned by search or supplied by the user. Returns the selected full record, including its body and proof metadata, or an `isError` result for an unknown ID.

### `memory_save`

Required: `title` (non-empty, at most 120 characters), `body` (non-empty string), and `kind` (`fact`, `decision`, `constraint`, `failure`, or `fix`). Optional: `project`, `status` (`PROVEN`, `UNPROVEN`, or `BLOCKED`; default `UNPROVEN`), `evidence`, `supersedes`, and `meta`. The `meta.error_memory` namespace is reserved for the structured `error_memory` tool and is rejected here.

Only set `PROVEN` when `evidence` is non-empty and `meta.evidence_kind` is one of `command_output`, `test_run`, `file_read`, `api_response`, or `user_statement`. Saving alone never proves a claim. The result reports its ID, status, deduplication classification and whether a row was written. Read and act on `UNCHANGED` and `CONFLICT` verdicts; do not repeat an unchanged fact.

### `memory_snapshot`

Required caller fields: `objective`, `current_state`, `next_action` (non-empty strings); `completed`, `in_progress`, `blocked`, `decisions`, `important_files` (arrays of strings); and `evidence` (array of objects with `claim`, `status`, `evidence`, and ISO-8601 `at`). Evidence status accepts `PROVEN`, `UNPROVEN`, or `BLOCKED`. The server derives `timestamp` and `project` and handles optional `session_id` attribution as described above; callers must not send these fields. An identical latest snapshot is reported as unchanged and is not written twice.

### `memory_lifecycle`

This additive tool manages lifecycle state without deleting a record. Required fields are `operation` and `record_id`. `operation` is one of `reinforce`, `supersede`, `retract`, `merge`, or `archive`.

* `reinforce` requires `source_type` and optionally records `source_ref`, `verified_at`, and `evidence_strength`. It adds idempotent provenance and does not promote `records.status`.
* `supersede` requires replacement `title` and `body`, and uses the target's project and kind unless explicitly repeated. It follows the same evidence gate as `memory_save`, preserves the old row, and creates a `SUPERSEDES` link. A proven target needs fresh proof on the replacement. `meta.error_memory` is reserved and rejected here.
* `retract` requires a non-empty `reason`, marks lifecycle status `CONTESTED`, and can link a related record with `CONTRADICTS`.
* `archive` requires a non-empty `reason`, marks lifecycle status `ARCHIVED`, and keeps the row readable in history mode.
* `merge` uses `record_id` as the canonical row and requires `duplicate_id`, a `reason`, the same project and kind, and folded-identical title and body. Similar text is rejected. The optional legacy `canonical_id` alias is accepted only when it equals `record_id`; a different value is rejected. The duplicate is logically archived; provenance and external links are retained, and both rows remain readable by ID.
* Lifecycle arguments are operation-specific. Fields for another operation are refused with `LIFECYCLE_ARGUMENT_NOT_APPLICABLE` instead of being silently ignored. `reinforce` accepts provenance fields, `supersede` accepts replacement fields, `retract` accepts an optional related record, `archive` accepts retirement proof, and `merge` accepts duplicate/link proof.

Lifecycle transitions are transactional and idempotent where the same provenance or edge is repeated. There is no automatic dialogue extractor: the model chooses whether a memory is worth writing, while BBDB validates and stores the requested transition. Errors such as `RECORD_NOT_FOUND`, scope mismatch, insufficient proof, and unsafe merge are returned with `isError: true`.

### `codebase_map`

This separate source-navigation tool indexes one explicitly selected project. It never uses the memory database and is excluded from memory Observability. TypeScript/JavaScript use the existing bounded token parser; Python, Rust and Go use bounded heuristic adapters. Pass an absolute `root` on each call, or configure the absolute `BBDB_CODEBASE_ROOT` environment variable. The server working directory is never treated as the target project.

Operations:

- `refresh`: scan and incrementally update the selected project's index. `rebuild: true` explicitly recreates the derived index if it is damaged.
- `search`: rank indexed file paths, declaration names and kinds, and bounded credential-redacted terms from JSDoc immediately before declarations.
- `file`: return one file's declarations, imports, dependents, and related tests.
- `symbol`: find exact declaration names and their file/test context.
- `related_tests`: pass exactly one `path` or `symbol`.
- `stats`: report index coverage and, with `verify_freshness: true`, hash the current supported files to compare them with the index.
- `impact`: pass exactly one `path` or `symbol`; use `mode: "direct"` for immediate callers or `mode: "impact"` for bounded transitive callers, with optional `max_depth`, `max_results`, `include_candidates`, `edge_types`, and `verify_freshness`.

Every operation accepts `root`; search, file, symbol, and related_tests operations accept `limit` from 1 through 20. File paths in results are project-relative. Search does not scan the tree; its freshness field means “as of last refresh.” Use `stats` with `verify_freshness`, or call `refresh`, before relying on a potentially stale map.

The cache is separate from the memory database and outside the project by default: `%LOCALAPPDATA%\\blackbird-db-cluster\\codebase-map\\<root-hash>.sqlite` on Windows, or the XDG/home cache directory on other systems. `BBDB_CODEBASE_MAP_DIR` can select another external directory. A cache directory inside the indexed root is rejected. The cache contains file metadata, declarations, static relative import/re-export edges, bounded call observations, package entry paths, and test associations; it does not store source bodies. Refresh updates are transactional. Search, file, symbol, related_tests, stats, and impact open the cache read-only.

`impact` returns one analysis per resolved declaration. Call edges point from caller to callee, while the impact result walks confirmed edges in the reverse direction to return direct and bounded transitive callers. `confirmed`, `candidate`, and `unresolved` observations are separate; only confirmed calls drive traversal, and non-confirmed calls never receive a fabricated target. Each result carries call line, target/source position, evidence, confidence, chain and the existing import/test provenance. Dynamic dispatch, reflection, trait/interface resolution, generated code and unindexed files remain unknown. `max_depth` is bounded to 8 and `max_results` to 100. File or duplicate-name targets expose `target_total` and `target_truncated` in the structured limits plus a target `truncated` flag; omitted declarations make completeness `inconclusive`. `verify_freshness: true` checks the filesystem without writing; stale or partial indexes are labeled before use.

The scanner skips `.git`, `node_modules`, build/output/cache directories, `.env` files, common key/certificate files, unsupported extensions, and all symbolic links. V2 caps the scan at 20,000 supported files, 1 MiB per file, 256 MiB total, and depth 32. It does not execute project content. Static edges are source evidence, not proof of runtime execution. Filename-based test links are marked heuristic unless a test import confirms them. Search indexes at most 64 unique terms from the immediately adjacent JSDoc after best-effort credential redaction; it does not retain or return comment text. Ordinary comments, source bodies, dynamic dispatch, reflection, compiler-config aliases, and runtime behavior remain outside the map. Python, Rust, and Go are indexed through bounded line adapters with heuristic confidence; their parser limitations are reported by the Codebase Map response.

Example calls:

```json
{"operation":"refresh","root":"C:\\\\work\\\\my-project"}
{"operation":"search","root":"C:\\\\work\\\\my-project","query":"createPaymentSession","limit":5}
{"operation":"file","root":"C:\\\\work\\\\my-project","path":"src/payments/session.ts"}
{"operation":"related_tests","root":"C:\\\\work\\\\my-project","symbol":"createPaymentSession"}
{"operation":"stats","root":"C:\\\\work\\\\my-project","verify_freshness":true}
{"operation":"impact","root":"C:\\\\work\\\\my-project","symbol":"buildRetrySchedule","mode":"impact","max_depth":3,"max_results":30,"verify_freshness":true}
```

If the cache is damaged, inspect the reported index status and explicitly call `refresh` with `rebuild: true`. This clears only the external derived cache and rebuilds from the selected working tree.

### `error_memory`

This typed view uses ordinary `failure` records with the namespaced JSON metadata key `error_memory`; it creates no parallel table or migration. That metadata namespace is reserved from generic `memory_save` and `memory_lifecycle` replacement calls. Operations are `save`, `search`, `get`, `update`, `confirm`, `contest`, and `supersede`. `save` accepts `OBSERVED`, `HYPOTHESIS`, or `FIXED_UNVERIFIED`; an exact repeat returns the existing id and never promotes its confidence. `update` preserves the previous version through `memory_lifecycle` supersede. `confirm` is limited to `FIXED_UNVERIFIED` and requires a test command, passing result, evidence text, and `evidence_kind` of `test_run` or `command_output`. A valid confirmation records state `VERIFIED`, outcome `passed`, matching evidence, and `asserted_by=caller`; the overall record remains `UNPROVEN` and `proof_promoted=false`. BBDB does not execute tests, inspect arbitrary command output, or independently attest to the claim. For compatibility, a stored `PROVEN` status on a v1 Error Memory row is masked as `UNPROVEN` by the shared record reader without rewriting the stored value. `contest` uses Lifecycle V1 retraction and marks the record `CONTESTED`.

Structured search applies the Error Memory metadata filter before the existing FTS5 candidate limit and Ranking V3 scoring. It searches project scope by default; pass `scope: "global"` or `scope: "both"` to include global examples. Each result reports its project, state, confidence, matched fields, ranking score, freshness and contradictory record ids. Matches are examples, not proof that a fix applies to a new incident. Exact same-signature/same-fix repeats deduplicate; differing fixes are preserved and linked with `CONTRADICTS` rather than resolved automatically.

All text fields are passed through the existing credential redactor before storage and before returning structured entries. Do not send full terminal logs; save the minimal relevant test result. The generic memory tools do not guarantee the same sanitization. Optional `code_refs` require an explicit `codebase_root` and a currently fresh Codebase Map; paths and symbols are checked against that map, and only relative paths, symbol names, and analyzer version are stored. Optional `invariant_refs` accept only IDs from the current confirmed Engineering Invariants catalog. `get` and `search` return those current rules next to the historical report, so the report cannot override a current invariant.

Examples:

```json
{"operation":"save","symptoms":["database is locked while writing"],"error_code":"SQLITE_BUSY","technology":["SQLite","Node.js"],"state":"HYPOTHESIS","cause":"A long write transaction holds the lock","cause_confidence":"hypothesis"}
{"operation":"update","record_id":"rec_...","state":"FIXED_UNVERIFIED","fix":"Bound the write transaction and retry SQLITE_BUSY."}
{"operation":"confirm","record_id":"rec_...","test_command":"node --test tests/store.test.ts","test_result":"24 passed, 0 failed","evidence":"Observed output: 24 passed, 0 failed","evidence_kind":"test_run"}
{"operation":"search","query":"SQLITE_BUSY write lock","scope":"both","limit":5}
{"operation":"contest","record_id":"rec_...","reason":"The test result came from a different project checkout."}
```

## Failure handling

On `isError: true`, use the returned error code/message to correct the specific invalid argument. Do not retry an identical invalid call. `ARG_INVALID` means the value has the wrong type, `ARG_UNKNOWN` means the field is not part of the tool, and `LIFECYCLE_ARGUMENT_NOT_APPLICABLE` means the field belongs to another lifecycle operation. A search with no hits is a valid result; check scope and, at most, make one distinct keyword rephrase before stopping.

Only Error Memory V1 redacts the structured fields it accepts. Other memory tools do not guarantee secret redaction. Never store or search for credentials or private tokens.

### `codebase_experience`

This tool is the deterministic Codebase Experience Engine. It uses the current external Codebase Map, the confirmed invariant catalog, and optional Error Memory context. It never calls an LLM, stores source bodies permanently, or applies a patch. Experience tables are part of the primary schema and were introduced in V17; the current checkout schema is V21. Missing primary tables return a schema-required error instead of running DDL. Set `BBDB_LEGACY_SIDECAR_STORES=true` or pass `primarySubsystemStores: false` to use the compatibility sidecar, then `BBDB_EXPERIENCE_DB` can choose an explicit path. Sidecar paths equal to `BLACKBIRD_DB` are refused with `EXPERIENCE_DB_PRIMARY_FORBIDDEN`; selected sidecar paths must be outside the indexed `root` after resolving existing path ancestors, including junctions and symlinks, and must be regular local files.

The required field is `operation`, one of `search`, `get`, `prepare`, `feedback`, `stats`, `skill_extract`, `skill_evaluate`, `skill_get`, `skill_feedback`, `skill_compose`, `skill_deprecate`, or `skill_stats`. Operation-specific fields are validated and fields belonging to another operation are rejected.

* `search` requires `root`, `project`, and `task`. Optional fields include `language`, `framework`, `change_type`, `path`, `symbol`, `requirements`, `related_errors`, and `limit` (1-3). It never returns more than three precedent candidates. Candidates include source path and span, symbol, current freshness, related tests, invariant references, bounded excerpt, static match reasons, V1/V3 scores, and historical observation status. `verified_skills` is a separate advisory result containing only fresh `VERIFIED` procedures from the exact project/root scope whose trigger tokens and machine-checkable preconditions match. A stale map returns `STALE_SOURCE`; no precedent above the deterministic threshold returns `NO_MATCH`.
* `get` requires `id` and can receive `root` and `project`. Project-scoped records require the matching `project` (and matching root identity when `root` is supplied); global records remain explicit transfer references. It returns a stored precedent or recommendation and, when a root is supplied, rechecks the source fingerprint.
* `prepare` requires `id`, `root`, and `project`. `target_path` and `target_symbol` are needed for a structured unified diff. The operation checks map freshness, symbol kind/name, imports, source hash, and declared `{{slot}}` values. It redacts credentials from the returned diff and refuses a diff over 12,000 Unicode code points with `NO_SAFE_TEMPLATE`. It returns `READY_FOR_REVIEW` only when the checks pass; otherwise it returns `NO_SAFE_TEMPLATE` or `STALE_SOURCE`. `automatic_application` is always false and the target bytes, Git state, and primary memory DB are unchanged.
* `feedback` requires a recommendation id, project, reaction, outcome, evidence level, and source type. Reaction (`ACCEPTED_UNCHANGED`, `ACCEPTED_MODIFIED`, `REJECTED`, `NOT_APPLIED`) and implementation outcome (`TESTS_PASS`, `TESTS_FAIL`, `ROLLED_BACK`, `UNVERIFIED`) are stored separately. Caller evidence remains caller evidence and `proof_promoted` is false. Repeated identical events are deduplicated.
* `stats` reports counts, scopes, outcomes, schema version, formula version, and the explicit limitation that the engine does not execute tests or measure model token usage.
* `skill_extract` projects current, root-bound AI Panic Evidence Ledger rows through Experience Ingest and creates `OBSERVED`/`CANDIDATE` procedures only from complete registered episodes. Re-imported ledger evidence is idempotent. Caller claims and ambiguous run-to-verification links are not eligible.
* `skill_evaluate` replays recorded evidence against a fixed procedure version. The initial thresholds are at least three independent held-out task fingerprints, at least three explicit recommendations on those held-out cases, and held-out precision 1.0; stale, wrong-scope and inapplicable recommendations have zero tolerance, and caller supplied threshold arguments cannot relax these requirements. The split is recomputed from the fixed algorithm/seed for independent registered cases. Every held-out evidence reference carries plan/task/run/analysis/logical-task identity and independently observed provenance; repeated evidence rows from one run remain one case, while reuse across cases blocks eligibility. One comparable failure blocks promotion; two independent comparable failures reject the version. Task, run, analysis, logical-task and evidence-reference duplicates, missing registered provenance, incomplete held-out verification, and any cross-split overlap make the report `INCONCLUSIVE`; they never count as independent support. The report records the fixed evaluation algorithm and split seed, and retrieval revalidates the manifest, fixed thresholds, split metrics, and held-out provenance before returning a `VERIFIED` procedure. This is event analysis, not command execution or real model/tool E2E.
* `skill_get` returns a scoped procedure, evidence references, negative cases, feedback and lifecycle history. `skill_feedback` records a versioned caller claim and never promotes a procedure; supply `feedback_id` with `correction_reason` to append a correction while preserving the original event. `skill_deprecate` removes a version from retrieval. `skill_compose` creates a new candidate only when the ordered source procedures have explicit compatible conditions and a recorded result-to-precondition link; verification is never inherited. `skill_stats` reports bounded store counts.

Example calls:

```json
{"operation":"search","root":"C:\\\\work\\\\my-project","project":"my-project","task":"resolve bearer auth user key","symbol":"verifyUserKey","path":"src/auth.ts","limit":3}
{"operation":"get","id":"exp_...","root":"C:\\\\work\\\\my-project","project":"my-project"}
{"operation":"prepare","id":"exp_...","root":"C:\\\\work\\\\my-project","project":"my-project","target_path":"src/auth-service.ts","target_symbol":"verifyUserKey"}
{"operation":"feedback","recommendation_id":"rec_...","project":"my-project","reaction":"ACCEPTED_UNCHANGED","outcome":"TESTS_PASS","evidence_level":"caller_reported","source_type":"test","source_ref":"local-suite","evidence_kind":"test_run","evidence":"reported 12 passed"}
{"operation":"stats"}
```

### `engineering_invariants`

This read-only catalog returns confirmed rules for the current BBDB checkout. It does not inspect or write the memory database and does not use memory ranking. `operation: "list"` accepts optional `query` and `limit` (1-20); all query terms must occur in a rule's id, text, command, tests, or references. `operation: "get"` accepts one exact invariant `id`. Results include the rule status, criticality, reason, scope, positive and negative verification cases, commands, tests, source links, documentation links, and limits of the check. No proposed rules are exposed as confirmed.

The current confirmed catalog is authoritative over historical memory. If an Error Memory record has `invariant_refs`, its read/search result includes `authoritative_invariants`; unresolved legacy IDs are returned separately and do not silently become rules.

```json
{"operation":"list","query":"error memory","limit":5}
{"operation":"get","id":"BBDB-ERROR-001"}
```
### Experience Brain

Experience Brain exposes five operations through the `ai_panic` operation
selector: `brain_recommend`, `brain_observe`, `brain_outcome`, `brain_policy`,
and `brain_rollback`. Fields are strict per operation; the runtime schema in
`tools/list` is authoritative. Operations use policy tables in the primary
`BLACKBIRD_DB` and the existing Experience Store for registered evidence.
Policy scope is `PROJECT` by default or explicitly `GLOBAL`; project outcomes
do not update another project's `PROJECT` policy.

`brain_recommend` derives task features and records a recommendation, its
alternatives, task/session/turn and investigation links when available, and
effective Policy version metadata. Its response also includes the bounded,
read-only `agent_runtime_context` for the exact supplied project root when the
primary database has the Local Agent Runtime Registry schema. The field lists
matching run status and a small recent tool/file event summary; it omits event
metadata and command text. Missing roots or registry tables return
`state: "UNKNOWN"` with empty run/event arrays. A completed run, exit code, or
observed file change remains process/activity evidence only: it does not
establish task outcome, causal attribution, or Policy reward. This context is
not included in task features or persisted outcomes. `brain_observe` appends bounded action,
tool, skill, causal-probe, verification, evidence, provenance, and revision
references to its Decision Trace. Public MCP action/provenance values are
caller claims, not trusted explicit strategy attribution. The Codex hook can
record trusted structured action provenance and `PostToolUse` observations;
it does not read hidden reasoning or infer a strategy from recommendation text.

Attribution is `EXPLICIT`, `OBSERVED`, `MIXED`, or `UNKNOWN`, with ordinal
confidence `HIGH`, `MEDIUM`, `LOW`, or `UNKNOWN` (not calibrated probabilities).
Only one actual strategy established through trusted structured records or a
qualifying ordered action sequence with `HIGH`/`MEDIUM` confidence can be a
direct Policy training target. Mixed and unknown traces remain inspectable but
do not train. `brain_outcome` associates a result and evidence references with
the trace. Accepted training requires eligible registered, current,
revision-bound verification evidence; a caller's `confirmed` flag, a reported
PASS, a zero exit code, or a file change alone does not prove task success.
Source references are deduplicated. Policy uses the existing bounded,
context-weighted update and version history; the recommendation strategy is
retained separately from the actual strategy.

Eligible evidence includes registered AI Panic verification and independently
linked verified Procedural Skill execution. BAE contributes through the AI
Panic verification path. Causal Investigation state, Error Memory labels,
Codebase Experience feedback, and shared coordination events are contextual or
corroborating data, not standalone reward. Shared observations need exact
actor and trace linkage to registered evidence; ordinary `DISCOVERY`,
`FOCUS_CHANGED`, and `FILE_TOUCHED` events are excluded. `brain_policy` returns
outcomes, Decision Traces, attribution and learning diagnostics, subject to
the project-detail limitation for `GLOBAL` scope. `brain_rollback` restores a
recorded policy version. These operations record and inspect evidence; they do
not launch tools or models.

Example calls:

```json
{"operation":"brain_recommend","project":"demo","root":"C:\\\\work\\\\demo","task":"trace the failing resolver","task_id":"task-1","investigation_id":"investigation-1","turn_id":"turn-1"}
{"operation":"brain_observe","project":"demo","root":"C:\\\\work\\\\demo","task":"trace the failing resolver","recommendation_id":"rec_...","task_id":"task-1","investigation_id":"investigation-1","actions":[{"kind":"symbol_trace","tool_use_id":"tool-1"}]}
{"operation":"brain_policy","project":"demo","root":"C:\\\\work\\\\demo","scope":"PROJECT"}
```

## AI Panic

The `ai_panic` tool exposes provider-neutral prompt analysis, plan/task graph
state, role profiles, leases, progress, result submission, explicit plan
revision and the independent acceptance gate. Its complete operation and argument schema is generated in
`docs/bbdb-mcp-contract.json`; the runtime is implemented in
`src/core/ai-panic.ts` and uses the current V21 primary schema (its subsystem
tables were introduced in V19) in `BLACKBIRD_DB` by default.
`primarySubsystemStores: false` or
`BBDB_LEGACY_SIDECAR_STORES=true` explicitly selects the legacy
`BLACKBIRD_AI_PANIC_DB` sidecar; neither mode runs runtime DDL.

The server never launches a model or claims that a foreign client installed a
system prompt. A compatible orchestrator consumes the returned role profile and
task contract, and registers a factual `PASS`, `NO_PASS`, `BLOCKED` or
`INCONCLUSIVE` verdict. Finalization requires a current independent `PASS`.

`analyze_prompt` does not include VERIFIED skill procedures by default. A caller
must explicitly set `include_verified_skills: true` for the advisory package;
`evaluation_skill_id` is a separate explicit route for held-out evaluation of a
candidate. This keeps skill retrieval opt-in while provider/model evaluation is
blocked and does not alter the existing AI Panic call order.

`dispatch_task` may additionally receive an absolute `root`, `target_symbols`,
and concrete `target_paths`. With `root`, AI Panic runs the read-only Codebase
Map preflight before calling the registered host adapter. The preflight is tied
to the plan revision and keeps confirmed callers, candidate/unresolved calls,
related tests, map freshness, and limitations in a bounded `codebase_preflight`
brief section. Impact and verification candidates never expand the task's
authorized `file_scope`. A stale/unavailable map or missing reliable target
returns an explicit blocked dispatch and does not invoke the host. Omitting
`root` preserves the legacy dispatch path and marks preflight as `NOT_RUN`.

AI Panic V2 keeps the same tool boundary and adds deterministic context,
evidence, protocol, analytics and orchestration operations:

* `compile_context`, `get_context`, `context_stats` build and inspect compact
  task packages. A package with no live root is `UNVERIFIED`; a changed
  Codebase Map makes it `STALE` rather than current.
* `append_evidence`, `get_evidence`, `list_evidence`, `list_execution_events`,
  `verify_evidence_status`, `invalidate_evidence`, and `evidence_stats` manage
  bounded, deduplicated, revision-linked evidence. `CLAIMED` never promotes to
  `INDEPENDENT_VERDICT` automatically. Execution event rows are appended by
  real AI Panic transitions. Caller supplied execution events are restricted
  to `CLAIMED`/`CALLER_REPORT`; observed transitions and registered test
  observations cannot be forged through MCP. `actor_id`, `attempt` and
  `correlation_id` are retained as bounded metadata.
* `protocol` returns provider-neutral Task, Agent Profile, Work Package, Result
  and Acceptance schemas. `validate_protocol` returns a deterministic hash or
  explicit validation errors for unknown critical statuses.
* `outcome_stats` reports measured control-plane metrics from the execution
  event ledger, including lifecycle duration, queue wait, retries, rework,
  resource conflicts, revision invalidations and current independent PASS
  rate. Missing observations are `null`/N/A; caller test reports remain
  claims, and provider billing/model-token counts are not inferred.
* `orchestrate` chooses `SEQUENTIAL`, `BOUNDED_PARALLEL` or `STAGED` from the
  DAG and bounded history. The recommendation does not launch workers and
  never weakens Engineering Invariants or the independent gate.

Example calls:

```json
{"operation":"compile_context","project":"demo","plan_id":"plan_...","task_id":"plan_...:implementation","root":"C:\\\\work\\\\demo","max_bytes":24000}
{"operation":"append_evidence","project":"demo","revision":3,"event_type":"test_run","category":"TEST_RESULT","source":"node --test","checks":["focused suite"],"result":{"status":"observed"},"dedupe_key":"test-run-3"}
{"operation":"list_execution_events","project":"demo","plan_id":"plan_...","limit":100}
{"operation":"protocol"}
{"operation":"outcome_stats","project":"demo"}
{"operation":"orchestrate","project":"demo","plan_id":"plan_...","available_parallelism":2}
```

The component design and temporary lab command are documented in
[AI-PANIC-V2.md](AI-PANIC-V2.md). The generated JSON contract remains the
authoritative schema.

