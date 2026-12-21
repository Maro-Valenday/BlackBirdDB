# Changelog — BlackBirdDB FTS 5 v23

This changelog belongs to the **legacy stable SQLite FTS5 edition**. Current BlackBirdDB development has moved to a separate Rust-based implementation; changes to that current line are not represented by this history.

“FTS 5 v23” is the edition label. It is distinct from the checked-in SQLite schema version (`SCHEMA_VERSION = 23`) and the npm package version (`0.3.0`).


The format is based on [Keep a Changelog](https://keepachangelog.com/). This project
is pre-1.0, so the minor position carries breaking changes and the patch position
carries fixes.

---

## [0.2.0] — BlackBirdDB 2.0

Retrieval, ranking, context budgeting, save-time deduplication, conflict detection,
freshness/stability, snapshot knowledge candidates, search telemetry, an optional
compaction hook, and a versioned v1 to v2 schema migration.

### Added

**Schema migration v2** (`SCHEMA_VERSION` 1 to 2, migration name
`v2_stability_candidates_telemetry`, defined in `src/core/store.ts`)

- `records.stability TEXT NOT NULL DEFAULT 'normal'` — the closed three-value class
  `durable | normal | volatile`.
- `records.source TEXT` — provenance, nullable on purpose so a pre-2.0 row reads as
  "not recorded" instead of asserting a provenance it never had.
- `knowledge_candidates` table plus `idx_candidates_project`.
- `search_telemetry` table plus `idx_telemetry_at`.
- `idx_records_stability` on `(stability, updated_at)`.
- `records_fts`, its three sync triggers and every v1 column are untouched.

**Migration tooling**

- `scripts/migrate.ts` — a runnable CLI with `--db`, `--backup`, `--dry-run`,
  `--rollback-from` and `--json`. It backs up with `VACUUM INTO`, **verifies the
  backup with four independent checks before applying anything**, and refuses a
  non-SQLite file by its header bytes before opening it. See `MIGRATION.md`.
- `src/core/migrate-v2.ts` — the migration library behind the CLI: planning,
  counting, backup, verification, apply and rollback.

**New core modules** (all pure, deterministic, zero dependencies)

- `src/core/normalize.ts` — loss-aware query normalization. Splits on
  `[^\p{L}\p{N}_]+`, additionally sub-splits `snake_case`, `kebab-case`,
  `dotted.names`, Windows paths, UNC shares, version strings and dotted event names
  into `compoundTerms`. No ASCII folding, no transliteration, no case destruction of
  non-ASCII; idempotent.
- `src/core/policy.ts` — the single `SCORING_POLICY` object (`version: 1`,
  `deepFreeze`d) holding every retrieval weight, threshold, cut point and the
  context budget. Every bonus is enforced to lie inside `bonusBand = {1.0, 1.12}`
  **at access time**, so an out-of-band policy throws instead of silently rewriting
  the ranking.
- `src/core/freshness.ts` — the `Stability` vocabulary, its half-lives
  (`volatile` 7 days, `normal` 60, `durable` 730), the exported deterministic
  `classifyStability` keyword classifier, `freshnessScore` in `[0,1]`, and
  `freshnessBand`.
- `src/core/ranking.ts` — `rankCandidates`, the ten named `RankFactor`s,
  `lexicalToUnit` (the monotone `1 - exp(bm25/6)` map), `relevanceOf`,
  `passesThresholds`, `BM25_EXP_SCALE`, and `bm25ColumnWeights()` which returns the
  weights **pre-ordered for the FTS5 column declaration**.
- `src/core/retrieval.ts` — the two-phase read path `retrieve()`. Phase A is a
  bounded, per-scope-split FTS5 candidate query; phase B is ranking, thresholding and
  the context budget. Also `SCOPE_POOL_SHARE`, `scopePoolGuarantees` and
  `LEXICAL_DEGENERATE_EPS`.
- `src/core/dedup.ts` — `classifySave`, the pure save classifier returning
  `CREATED | UNCHANGED | SUPERSEDE | CONFLICT` with a stable machine-token `reason`.
  Also the only definition of `DEDUP_THRESHOLDS`.
- `src/core/conflict.ts` — `findConflicts`, the opposing-claim marker axes, the
  version axis, and the overlap gates. Structurally read-only: it holds no database
  handle and contains no SQL verb.
- `src/core/candidates.ts` — `extractCandidates`, `saveCandidates`,
  `listCandidates`, `promoteCandidates`. Every candidate is `UNPROVEN`; there is no
  code path that could set it to anything else.
- `src/core/telemetry.ts` — `recordSearch`, `trimTelemetry`,
  `sanitizeQueryForTelemetry`, `redactCredentials`, and the closed vocabularies
  `NO_HIT_REASONS` and `NO_HIT_CODES`.

**Optional compaction integration** (`src/plugin/index.ts`, `src/plugin/config.ts`)

- Registers `ctx.session.hook("compaction", cb)` — the v2 surface, the only one
  observed to be delivered on the installed OpenCode.
- Default **off**, via `BLACKBIRD_COMPACTION` or the `compactionContext` plugin
  option. Ordinary persistent memory works with it disabled.
- Capped at `DEFAULT_COMPACTION_MAX_RECORDS = 3` and
  `DEFAULT_COMPACTION_MAX_CHARS = 800`.
- `appendCompactionContext(payload, block)` returns whether it actually injected, so a
  missing field is a `false` plus a log line rather than a silent no-op. No fallback
  is substituted when the hook is absent.

**Search diagnostics in the tool result**

- `no_hit` (`no_hit_code` + `no_hit_reason`) — emitted only on an empty result.
- `CONFLICT_DETECTED` — contradictions **among the returned hits**, report-only.
- `explain[]` — five markers per hit: `MATCH`, `SCOPE`, `STATUS`, `EVIDENCE`,
  `FRESHNESS`. The full ten-factor decomposition is computed and retained internally
  but is deliberately not in the model-facing payload.

### Changed

**`memory_search`**

- **The context budget, not `limit`, is usually what shortens a result set.** v1 had no
  character budget. Measured on this project's own 22-record fixture at 216-217
  characters per hit: the default `maxChars` of 4000 returns 18 hits, and
  `max_chars: 100000` returns the full 20. `limit` still caps at 20 exactly as before.
- New optional arguments: **`max_chars`**, **`max_tokens`**, **`pool_size`**. All three
  are integers and a non-integer is refused with `ARG_INVALID` rather than narrowed.
  `pool_size` is clamped into `[20, 50]`; the default pool is 40 and is never "all
  matching rows".
- Ranking is now two-phase and scored, not raw bm25 order. Hits are ordered by a
  deterministic `score`, tie-broken by `id`.
- `scope: "both"` no longer starves global knowledge. Each scope group is guaranteed
  `ceil(poolSize * 0.25)` pool slots, with the remainder going to whichever group still
  has candidates, project first. Before this change, a pool crowded with project rows
  left global rows unreachable through the very scope that exists to serve cross-project
  recall — measured on a fixture where `scope = "global"` returned 3 global rows and
  `scope = "both"` returned none.
- `max_tokens` does not tokenize. There is no tokenizer and no `node_modules` in this
  project, so the effective budget is expressed in characters and `max_tokens` is a
  clamped, recorded number.

**`memory_save`**

- The response now carries **`dedup_classification`**, **`dedup_reason`**,
  **`dedup_match_id`** and **`dedup_inspected`**, plus `promoted_candidates`.
- **`CONFLICT_DETECTED`** is emitted whenever a conflicting pair involving this save
  exists — not only when the dedup classifier's own verdict was `CONFLICT`, so the
  signal cannot be lost to a disagreement between two detectors.
- An existing `PROVEN` record is **never** modified because of a conflict.
- `stability` and `source` are now written on every row. `stability` is **derived** by
  the deterministic classifier: `memory_save` exposes no `stability` argument and sets
  `additionalProperties: false`, so the caller cannot declare it.

**`memory_snapshot`**

- Snapshot rows are written with `stability = "volatile"` and `source = "snapshot"`
  explicitly, instead of taking the column defaults.
- **Knowledge candidates are extracted automatically** and the result now carries
  **`candidates`** (a count) and, on failure, **`candidates_error`**.
- `CreateSnapshotResult.candidates` is a **newly required field on that TypeScript
  type**. The MCP wire format change is additive, so an existing client is unaffected;
  any TypeScript caller constructing that result must now supply the field.

**MCP surface**

- Still **exactly four** tools. `TOOL_NAMES` is unchanged: `memory_search`,
  `memory_get`, `memory_save`, `memory_snapshot`. Reranking, budgeting, dedup, conflict,
  candidates and telemetry are internal capabilities, not new tools.
- `structuredContent.hits[]` still carries **exactly** the seven v1 keys — `id`,
  `kind`, `title`, `status`, `project`, `updated_at`, `excerpt` — rebuilt key by key
  rather than spread from the 2.0 hit, so a future field cannot leak into the pinned
  shape. `excerpt` is still at most 200 code points and is still the only body text in
  a result.
- The additive 2.0 markers (`relevance`, `source_scope`, `stability`, `score`,
  `explain[]`, `truncated`, `no_hit`) are rendered in the text block, where v1 already
  put `source_scope`.

**Version**

- `package.json` and the advertised MCP `serverInfo` both move from `0.1.0` to
  `0.2.0`.

**Tests**

- `node --test` from the project root: **450 pass, 0 fail** across 18 files, up from 169
  in 0.1.0. No test was removed and the v1 suite is intact.

### Known limitations

These are properties of the shipped 0.2.0 code, not roadmap items. They are recorded
here so a reader is not misled by a feature name.

**Security**

- **BlackBirdDB does not guarantee secret redaction.** There is no secret
  classification layer and no redaction on the record write path. `records.title`,
  `records.body`, `records.meta`, `knowledge_candidates.claim` and every snapshot field
  are persisted exactly as received.
- The **only** redacted value anywhere is the `search_telemetry.query_preview` column.
  Its redactor targets `key=value` / `key: value` forms and a fixed set of token shapes
  (PEM, JWT, AWS, GitHub, Slack, `Bearer`). **A secret expressed in sentence form with
  no key — `"my token is abcdef123456"` — is not redacted** and is stored in that
  preview. Redaction does run before truncation, so a credential cannot survive by
  being pushed past the preview limit.
- Telemetry can be switched off entirely with `BLACKBIRD_TELEMETRY=off`.

**Retrieval and ranking**

- The **`title_match` bonus is confounded** with the 10x FTS5 title column weight and
  cannot be isolated by any fixture: a record earns the bonus precisely when it has a
  term in its title, which is exactly what bm25 already rewards. Both mechanisms exist
  and the resulting order is asserted; their independent contributions are not
  measurable on the same corpus.
- `BM25_EXP_SCALE = 6` is reasoned, not calibrated against this schema's measured bm25
  distribution. The `stale` penalty magnitude and the `high`/`medium` relevance cut
  points are arithmetically derived, not retrieval-quality measured.
- Two **independent** gates can drop a row v1 returned. `minLexical` does; and
  `minFinal = 0.1` does so **separately** — a measured 5-row/2-hit corpus produced a
  mapped lexical of `0.105`, above `minLexical`, and still returned zero hits because the
  final score fell below `minFinal`.
- `SUPERSEDED` never appears in an ordinary result; it is reachable only through the
  explicit `include_superseded` argument.

**Schema**

- **There is no `confidence` column and no stored `confidence` field.** Confidence is
  derived at ranking time from status + evidence + freshness and surfaces as the
  `relevance` band. A stored float would be a second source of truth that drifts
  invisibly.
- **`records` has no `scope` column.** Scope is `project === "OpenCode-Global"` and
  nothing else, deliberately, to keep one source of truth for project isolation.
- `knowledge_candidates` has **no UNIQUE constraint** on `(project, claim)`; idempotency
  is the writer's job.
- **A knowledge-candidate id is stable per extraction batch, not per claim.** A re-save
  after a partial batch could mint a different id for the same claim text. No duplicate
  row can result, but the id is not a durable handle for a claim.

**Snapshots and candidates**

- **Automatic plugin snapshots produce zero candidates.** Candidate extraction lives in
  the MCP layer's snapshot handler; `src/plugin/index.ts` calls `createSnapshot`
  directly and bypasses it. Candidate mining requires an explicit `bb_memory_snapshot`
  call.
- `stability` is derived by a keyword classifier and cannot be set by a caller through
  MCP. A caller who needs a specific class must express it in the title, body or kind.

**Compaction**

- **Hook delivery is observed; hook effect on the generated summary is UNPROVEN.** The
  callback fires (4 firings, each on a compaction that reached `status = completed`), but
  no end-to-end run has read an injected marker out of a produced summary. Treat this
  feature as PARTIAL, not working.
- The manual compaction path is unmeasured — every manual attempt returned
  `compaction.unavailable`.
- The host's handling of a non-callable `setup()` return is unresolved. The shipped
  plugin return is callable *and* carries `.dispose()`, so it is safe under either host
  behaviour; which behaviour this host has was not established.

**Maintenance and history**

- **There is no chain-health detector.** Supersede integrity is maintained by
  construction on the write path and by a guard in `deleteRecord`, but no exported
  function enumerates dangling pointers, detects cycles, or names the canonical head of
  a lineage, and a caller cannot ask the server to check.
- **`deleteRecord` is not reachable from any MCP tool.** Consequently there is no
  destructive operation anywhere over the MCP surface.

**Performance**

- **No benchmark is recorded.** Latency for `memory_search`, `memory_save` and snapshot
  generation has not been measured in this repository, and no performance claim should be
  drawn from this release. The pool and the budget are both bounded by construction.

### Migration

0.1.0 to 0.2.0 requires a schema migration, which is applied automatically when the
database is opened. To take and verify a backup first, or to roll back, use
`scripts/migrate.ts`. **Take a backup and verify it before applying.**

---

## [0.1.0]

Initial working release: SQLite storage with FTS5, four MCP tools (`memory_search`,
`memory_get`, `memory_save`, `memory_snapshot`), project/global/both scopes,
automatic snapshots via the OpenCode plugin, four skills, proof-oriented status
(`PROVEN` / `UNPROVEN` / `SUPERSEDED`), evidence metadata, superseding history,
project isolation, and session-to-session recovery with no full-database context
injection. 169 tests.

[0.2.0]: https://example.invalid/blackbirddb/compare/v0.1.0...v0.2.0
[0.1.0]: https://example.invalid/blackbirddb/releases/tag/v0.1.0