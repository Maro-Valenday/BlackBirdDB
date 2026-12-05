# MIGRATION SAFETY — ordinary runtime never performs DDL

**Date:** 2026-10-06
**Project:** repository root (`.`)
**Status of this file:** AUTHORITATIVE for the rule in §1. Where it disagrees with any
other prose about automatic migration, this file wins.
**Scope:** one rule, the failure modes it produces, the command that performs a migration,
the one option that relaxes the check, and the limits it does not remove. Nothing here is a
proposal.

**How to read this file.** §1 is a rule and is worded as one. §2–§4 are an operator runbook:
what you will see and what to do about it. §5 is the incident that motivated §1. §6 is what
§1 does **not** buy you. §7 points at prose elsewhere in the repo that this change has made
wrong. §8 is how to check the claim yourself.

**Related file, and it disagreed with this one.** `MIGRATION.md` (project root) is the migration
runbook. **Its §10 and its step-5 note described the removed behaviour** — "the migration also runs
automatically when the database is opened (`migrate()` is called on open)". Both have been corrected
to match the invariant below; see §7.

---

## 1. The invariant, stated as a rule

> **Ordinary runtime NEVER performs DDL. Reading and writing data is not writing schema.**

Ordinary runtime — the MCP server, the plugin, anything that calls `openStore()` — may open a
database file, read it, and write rows. It may not `CREATE`, `ALTER`, `DROP`, or migrate. Schema
DDL happens in exactly one sanctioned place: the explicit command in §3.

The two halves are the whole point and must not be merged. **READ/WRITE DATA ≠ WRITE SCHEMA** is
the invariant; `openStore` enforcing it is the mechanism.

### 1.1 What changed

`openStore()` used to carry this:

```ts
if (!readonly && options.migrate !== false) { migrate(db); }
```

It is gone. The `migrate?: boolean` option was **removed** — not defaulted to `false`. A
leftover caller passing `migrate` is a type error at compile time rather than a silent skip at
run time. No occurrence of a `migrate:` option survives in `src/` or `scripts/` as an API
reference; the only mention left anywhere in the tree is deliberate historical prose at
`src/core/store.ts:532`, which records what the option used to do and why it was removed.
(An earlier revision of this paragraph said "the only two mentions" and cited
`src/core/migrate-v2.ts:694` as a second one. That comment has since been rewritten, so the
count was wrong; it is corrected here rather than left to be discovered again.)

In its place: `schemaCheck?: "enforce" | "skip"` (`src/core/store.ts:386`). `"enforce"` is the
default. §4 covers `"skip"` and why it cannot be used to mutate a schema.

### 1.2 Why `openStore` cannot perform DDL

Not by convention — by construction, and the construction is asserted:

* `migrate()` is **called from exactly one place in `src/`**: `src/core/migrate-v2.ts:791`, inside
  `applyMigration()`. That module is unreachable from runtime — its only two importers in the whole
  tree are `scripts/migrate.ts:33` and `tests/migration-v2.test.ts:51` (every other mention of
  `migrate-v2.ts` in `src/` and `tests/` is comment prose, not an import).
* `openStore`'s body contains no `migrate()` call and no DDL statement. It runs exactly three
  `db.exec` statements on a read/write open, all pragmas:
  `PRAGMA journal_mode = WAL` (`src/core/store.ts:552`),
  `PRAGMA foreign_keys = ON` (`src/core/store.ts:570`),
  `PRAGMA busy_timeout = 5000` (`src/core/store.ts:572`). None is DDL.
* `assertSchemaReady` is **read-only by construction**: it only SELECTs from `sqlite_master` and
  `schema_migrations`. No statement in it creates, alters or drops anything.

`tests/migration-safety.test.ts:577` (test 18.8) asserts this structurally, by extracting the
`openStore` body with brace counting rather than by grepping prose: no `migrate(` call, none of
`CREATE TABLE` / `ALTER TABLE` / `DROP TABLE` / `CREATE INDEX` / `CREATE TRIGGER` / `CREATE VIEW`,
and every `db.exec` argument must begin with `PRAGMA`, `BEGIN IMMEDIATE`, `COMMIT` or `ROLLBACK`.
It additionally asserts the MCP server's opener passes neither `schemaCheck:` nor `migrate:`
(`:620-625`).

### 1.3 What the failure looks like instead

Refusing is loud and named, and it closes the handle first. On every non-readonly open
(`src/core/store.ts:574`), `assertSchemaReady` runs; a refusal calls `db.close()`
(`src/core/store.ts:594`) before re-throwing (`:599`). The close is not tidiness: without it, a
long-running process retrying against an old file would leak one mapped handle plus its `-wal` and
`-shm` sidecars per attempt.

The refusal is deliberate, and it is better than the alternative. A silent DDL changes a schema
nobody reviewed, at a moment nobody chose, with no backup and no verification. §5 is what that
cost when it happened here.

---

## 2. What happens now on an incompatible file

`assertSchemaReady(db, path)` (`src/core/store.ts:433`) raises **three named codes, at seven
distinct raise sites**. The condition "the schema is wrong" is not one condition, so it is not one
code — and `SCHEMA_MIGRATION_REQUIRED` covers two genuinely different situations (no bookkeeping
at all, and bookkeeping that is merely behind), while `SCHEMA_INCOMPATIBLE` covers four.

| Code | Raised when | What the operator should do |
|---|---|---|
| `SCHEMA_MIGRATION_REQUIRED` | No `schema_migrations` table at all — a fresh path, or a file that is not a BlackBirdDB database (`:438-445`) — **or** the recorded version is behind this build (`:485-493`) | Run the §3 command. |
| `SCHEMA_VERSION_TOO_NEW` | The file was written by a build that knows a version this one does not (`:476-483`) | **Upgrade the build.** Do not migrate. Migrating here would be a downgrade wearing a migration's clothes. |
| `SCHEMA_INCOMPATIBLE` | The bookkeeping itself is malformed: a non-integer `version`, an empty `applied_at`, or `schema_migrations` unreadable (`:453-471`); **or** a **gap** in the recorded versions — v4 recorded, v3 absent (`:498-510`); **or** the current version is claimed while a sentinel table is missing (`:512-522`) | A human decides. Restore from a backup, or run the §3 command once that decision is made. There is no safe automatic reading of any of these. |

`SCHEMA_VERSION_TOO_NEW` and `SCHEMA_INCOMPATIBLE` deliberately point away from "just run
anything": the messages state that nothing was changed and that no best-effort repair was
attempted. The gap arm names **which** version is missing (`details.missing`, asserted at
`tests/migration-safety.test.ts:499-503`); the sentinel arm names **which** table
(`details.missingTable`, asserted at `:522`).

Every one of these messages names the remedy
`node scripts/migrate.ts --db <path> --backup <path>` (`src/core/store.ts:434`) and states that
the file was opened **without being changed**.

### 2.1 The refusal propagates as a named failure, not a crash

* **MCP server:** a refused store open surfaces as `STORE_UNAVAILABLE`
  (`src/mcp/server.ts:190`). `tests/migration-safety.test.ts:267` (test 18.2) drives the real
  production opener against a v(N-1) file and asserts the JSON-RPC response matches
  `STORE_UNAVAILABLE`, mentions a migration, and that no store is left open — plus that the MCP
  server neither upgraded the file nor moved a single schema object.
* **Plugin:** one prefixed log line, `BLACKBIRDB_PLUGIN_ERROR store-open-failed: …`
  (`src/plugin/index.ts:145`, `:465`), and the compaction attempt reports reason
  `store-unavailable`. `tests/migration-safety.test.ts:310` (test 18.3) asserts the same against
  the plugin's real default opener.
* **Concurrency:** `tests/migration-safety.test.ts:537` (test 18.7) opens eight concurrent
  runtimes against the same old file and asserts all eight refuse with
  `SCHEMA_MIGRATION_REQUIRED` and that the current version was **not** recorded — no runtime may
  succeed by migrating behind the others.

---

## 3. The migration workflow

One command. This is the only sanctioned way a schema changes.

```
node scripts/migrate.ts --db <path> --backup <path> [--dry-run] [--json]
```

This is the migration tool's current usage text (`scripts/migrate.ts:34-48`). Recovery is a
separate command and is never implicit.

### 3.1 `--backup` is required, and its absence is a different exit code

`--backup` is required for apply and for `--dry-run`. A missing backup is a **bad invocation**, not
a failed stage:

```
stage=usage: --backup <path> is required (the backup step is never skipped)
```

and the process exits **2** before touching the database (`scripts/migrate.ts:213-215`, `:115`).
`tests/migration-safety.test.ts:421` (test 18.5) asserts exit 2, the `--backup <path> is required`
text, that nothing migrated and no schema object moved, and — as a non-vacuity arm — that the
*same* database with a backup exits 0.

### 3.2 Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | a **named stage** failed; the stage is always named in the output |
| `2` | the invocation itself is wrong (missing/unknown flag) |

(`scripts/migrate.ts:8-10`, `:52`.) With `--json`, a failure prints one object carrying
`error.code` and `error.stage` (`scripts/migrate.ts:253-265`); a usage failure uses code `USAGE`,
stage `usage` (`:111`).

### 3.3 Ordering: backup → verify backup → migrate → report

`applyMigration()` (`src/core/migrate-v2.ts:823`) runs the stages in this order, and the order is
the contract:

1. **open/plan** - Existing targets are opened read-only before the backup. `planMigration` and
   the migration-history validation run on that handle; row counts are taken **here**, on the
   un-migrated database, so "before" means before.
2. **backup** - `backupDatabase` (`src/core/migrate-v2.ts:465`). The method is
   `VACUUM INTO`, never a file copy of the `.db` (`:372`, `:349`, `:386`). An existing backup
   target is **refused, not overwritten** (`:366`) — the tool will not delete a backup you may
   still need. `--dry-run` reports the plan and writes **nothing at all, not even the backup**
   (`:738-765`).
3. **verify-backup** - `verifyBackup` (`src/core/migrate-v2.ts:682`) opens the
   backup read-only and compares it against the live database on four independent checks:

   | Check | Catches | Defined |
   |---|---|---|
   | `per-table-counts` | a missing or extra table, or a row that was never written | `src/core/migrate-v2.ts:558` |
   | `records-row-identity` | an edited body at an unchanged row count | `:587` |
   | `records-aggregate` | totals and spreads, independently of the row-by-row comparison | `:618` |
   | `sqlite-master` | an index, trigger or column that exists on one side only | `:635` |

   If verification fails the tool raises `BACKUP_VERIFY_FAILED` and **nothing is migrated**
   (`:779-786`).
4. **migrate** — after the backup is verified, the read-only handle is closed and a read/write
   handle is opened for `migrate(store.db)` (`:933`). This is the single DDL call site in `src/`.
5. **report** — after integrity/FK checks, counts, the list of schema objects created by this
   migration, and `schemaVersionBefore -> schemaVersionAfter`.

**On any failed stage the target is left in place and is not automatically restored.** The CLI
returns `MIGRATION_FAILED_RECOVERY_REQUIRED`, includes an attempt id and failing stage, and writes
a diagnostic artifact when possible. Retain the verified backup and inspect the target before any
recovery action.

A non-SQLite file is refused **before it is opened**, by its header bytes
(`assertSqliteDatabaseFile`, `src/core/migrate-v2.ts:183`; called from `scripts/migrate.ts:222`),
because on this runtime the `node:sqlite` constructor opens such a file without complaining.

### 3.4 The command migrates, and preserves data

`tests/migration-safety.test.ts:359` (test 18.4) builds a genuine v(N-1) database, runs the command,
and asserts: exit 0; `schemaVersionBefore = SCHEMA_VERSION - 1` and `schemaVersionAfter =
SCHEMA_VERSION`; only the missing version in `applied`, the pre-existing ones reported in
`alreadyApplied`; the backup exists and is non-empty; every backup verification check passed; the
three pre-existing `schema_migrations` rows survive **byte-for-byte** — an upgrade that rewrote
its own history would be indistinguishable from a fresh install there; and the upgraded file then
opens under an ordinary runtime, which is what makes the §2 refusal a real remediation rather than
a dead end.

The pre-existing-version assertion is also an idempotency claim: the bookkeeping is appended to,
never recreated.

### 3.5 Explicit recovery (disposable scope only)

```
node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> --dry-run
node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> --apply --confirm-target <canonical-target> --confirm-backup-sha256 <hex> --expected-target-sha256 <hex>
```

Recovery is a separate, hash- and identity-confirmed operation implemented by
`src/core/migration-recovery.ts`. The CLI accepts only `--scope disposable`; production recovery,
force flags, and caller-supplied ownership evidence are rejected. Dry-run is the default, and an
apply requires explicit target, backup hash, and expected-target hash confirmations. There is no
`--rollback-from` option and no automatic target replacement in `scripts/migrate.ts`.

---

## 4. `schemaCheck: "skip"` — and why it cannot mutate anything

```ts
schemaCheck?: "enforce" | "skip" | undefined;   // src/core/store.ts:386
```

`"skip"` disables **a check**. It can make `openStore` fail to *notice* a bad schema. It can
never make it *change* one.

**Why, precisely:** the gate is `if (options.schemaCheck !== "skip")`
(`src/core/store.ts:574`) — it guards the *call to `assertSchemaReady`*, which is read-only. The
body of `openStore` contains no `migrate()` call and no DDL statement at all (§1.2). `"skip"`
therefore removes one read-only assertion from a path that has no write capability to expose.
A capability that can only disable a check is safe to expose; a boolean that performs DDL is not.

That asymmetry is asserted structurally, not asserted in prose: test 18.8
(`tests/migration-safety.test.ts:577`) extracts the `openStore` body and fails if it contains a
`migrate(` call (`:606`) or any of `CREATE TABLE` / `ALTER TABLE` / `DROP TABLE` / `CREATE INDEX` /
`CREATE TRIGGER` / `CREATE VIEW` (`:607-609`), and requires every `db.exec` argument to begin with
`PRAGMA`, `BEGIN IMMEDIATE`, `COMMIT` or `ROLLBACK` (`:611-615`). Those assertions hold for
**every** value of `schemaCheck`, which is the point: there is no argument that reaches DDL.

### 4.1 Every caller that uses it

| Site | Why |
|---|---|
| `src/core/migrate-v2.ts:720` | The production use. `applyMigration` must open its target **before** backing it up, so the file is by definition not current yet - that is the entire job of the tool. |
| `tests/migration-safety.test.ts:255` | `openMigratedStoreForControl`, the fixture builder that produces a current schema on purpose, used only for non-vacuity arms. |
| `tests/cluster-19-eval-fk.test.ts:648` | Inspecting a connection's pragma without migrating. |

No other caller in the tree passes `schemaCheck` at all, and the MCP server's opener is asserted
never to pass it (`tests/migration-safety.test.ts:620-625`).

---

## 5. The observed incident — this is why §1 exists

**This risk is not theoretical. It happened on this host.**

An ordinary running process applied migration v4 to `data/blackbird.db` **by itself**, at

```
version 4, applied_at = 2026-10-05T15:58:26.979Z
```

No agent opened the live database for write. An ordinary process did it implicitly, with no
migration action and no review boundary. The incident record places it roughly 24 minutes after
the migration code appeared on disk.

Read from the file itself, read-only:

```
[{"version":1,"applied_at":"2026-10-02T16:35:42.471Z"},
 {"version":2,"applied_at":"2026-10-04T11:54:42.530Z"},
 {"version":3,"applied_at":"2026-10-05T01:07:29.797Z"},
 {"version":4,"applied_at":"2026-10-05T15:58:26.979Z"}]
```

The three earlier versions carry stamps hours to days apart, each from a deliberate migration
run. Version 4 is different in kind: it appeared ~15 hours after v3, written by nothing that
claimed to be a migration.

Two filesystem timestamps place that write inside ordinary authoring work.
`docs/SPEC-3.0-CLUSTER.md` — the design contract of the previous iteration — has mtime
`2026-10-05 15:58:07`, i.e. **19.979 seconds before** the `applied_at` above, and
`docs/REPORT-CLUSTER.md` was finished at `16:01:14`. The migration landed in the middle of a
session that was writing documents, with no migration action and no database opened for write by
the author. That is the shape of the defect: DDL arriving as a side effect of ordinary work.

*Caveat on this evidence:* the two `applied_at` stamps inside `schema_migrations` are recorded by
the database and are solid. The two mtimes are filesystem metadata and are weaker — they can be
rewritten by a later copy or sync. Read them as corroboration of the placement, not as the proof.
The proof is the `applied_at` itself.

**The data was not corrupted, and the migration SQL was not wrong. The defect is that ordinary
runtime could cause DDL at all.** A correct migration applied at an unreviewed moment, by a
process that was only supposed to be reading and writing records, is still a change nobody chose
to make.

This is a **deployment / operational safety finding, separate from product correctness.** It is
not a foreign-key defect and must not be reported as one. The `PRAGMA foreign_keys = ON` line at
`src/core/store.ts:570` is documented in its own comment as defence in depth and measured
redundant on this host — it is not the mechanism of this incident and this incident is not
evidence about it.

**What would have happened instead, with the code as it now stands:** the process would have been
refused with `SCHEMA_MIGRATION_REQUIRED`, naming `node scripts/migrate.ts --db <path> --backup
<path>`, having changed nothing. That is `tests/migration-safety.test.ts:208` (test 18.1), which
asserts the refusal code, that the message names the command, and — as the load-bearing
assertion — that the recorded versions and the full `sqlite_master` inventory (every table, index
and trigger, with its SQL) are both unchanged.

---

## 6. Known limits of this change

Stated plainly. None of the four below is closed by §1.

### 6.1 The startup check validates the current runtime shape

`assertSchemaReady` verifies the core tables plus the V22 exchange tables
`memory_acquisition_ledger` and `bae_memory_outbox` (`src/core/store.ts:669-678`). It then
requires every column listed by `V22_SCHEMA_TABLES` (`src/core/migrate-v22.ts:9-21`) and the
following four index definitions (`src/core/migrate-v22.ts:23-28`):

- `memory_acquisition_ledger_scope`: `(project, root, session, created_at)`
- `memory_acquisition_ledger_idempotency`: `(idempotency_key, project, root, session)`
- `memory_acquisition_ledger_status`: `(status, updated_at)`
- `bae_memory_outbox_ready`: `(status, available_at)`

Additive columns remain allowed for forward-compatible files; a missing or differently-defined
required index is `SCHEMA_INCOMPATIBLE`.
The explicit migration command still performs the exhaustive backup comparison; startup shape
validation is the fail-closed runtime boundary, not a byte-for-byte schema audit.

`src/core/migrate-v2.ts` retains the exhaustive verification — that is what
`verifyBackup`'s `sqlite-master` check is for (§3.3), and it runs only in the explicit command.

`tests/migration-safety.test.ts:627` (tests 18.6b/18.6c) pins missing and malformed V22 shape
refusals, while the migration verifier remains responsible for full backup equivalence.

### 6.2 The check also runs on readonly opens

`openStore({ path, readonly: true })` now runs the same read-only `assertSchemaReady` check. This
enforces §1 — which is the case that matters, since a readonly handle cannot write a schema in the
first place. A successful readonly open therefore includes the same schema-readiness gate unless
the caller explicitly passes `schemaCheck: "skip"`, which is reserved for migration planning and
fixture provisioning. The skip escape hatch must not be read as runtime compatibility evidence.

### 6.3 `openStore` does set `journal_mode = WAL`

This is not DDL — it is a storage-mode setting — but it rewrites two header bytes, so it is
reported here rather than folded into "nothing changed". It is excluded from the
`sqlite_master`-inventory instrument for exactly that reason
(`tests/migration-safety.test.ts:243-246`).

### 6.4 The arrival time of the v4 code cannot be re-derived from the tree

§5's ~24 minutes comes from the incident record. The present tree cannot confirm it: the snapshot
`_BASELINE_BBDB_2026-10-05` (05:49:49) does not contain `MIGRATION_V4`, while today's
`src/core/migrate-v3.ts` has an mtime of 2026-10-05 20:33:05 — **later** than the 15:58:26.979Z
stamp, because the file was edited again during this fix. The `applied_at` timestamp in §5 is
directly readable and was measured; the code-arrival interval is a recorded fact about that
moment, not a property the current tree still carries.

---

## 7. Stale references outside `docs/`

**1. `MIGRATION.md` §10 and the step-5 note — FIXED.** Both documented the
removed behaviour: *"The migration also runs automatically when the database is
opened (`migrate()` is called on open)…"*. That text has been rewritten to state
that ordinary runtime never performs DDL, to describe the three refusal codes,
and to record the 2026-10-05 incident that motivated the change. Everything else
in `MIGRATION.md` (§2 command reference, §3 backup, §4 the four checks, §6
idempotency, §7 rollback) was already accurate and remains the operator
reference.

**2. `src/core/migrate-v2.ts` — a comment that described the removed
`openStore(..., migrate: false)` option. RESOLVED.** An independent gate found
this still naming the deleted option as current API. The backup-workflow
docblock now describes `schemaCheck: "skip"` and states why that flag can only
disable a CHECK and never change a schema. The code at `:720` passes
`schemaCheck: "skip"`, and `migrate(store.db)` runs at `:791`.

There is now exactly **one** surviving mention of the removed option anywhere in
the tree, and it is deliberate historical prose: `src/core/store.ts:532`
("*it used to `migrate(db)` unless the caller passed `migrate: false`*"), which
documents what was removed and why. It is not an API reference and must not be
"fixed" into one.

---

## 8. Verifying §1 yourself

Read-only. Does not open the live database for write.

```
# 1. the invariant as a rule: what an ordinary runtime open does to a v(N-1) file
$env:BLACKBIRD_TEST_TMP='<temporary-root>/bbdb-test'
node --test tests/migration-safety.test.ts
```

That file is eight named tests and nothing else: 18.1 refusal with no DDL · 18.2 MCP startup refuses
· 18.3 plugin startup refuses · 18.4 the explicit command migrates and preserves data · 18.5 no
`--backup` means exit 2 and no change · 18.6 a distinct code per condition, with non-vacuity arms ·
18.7 eight concurrent runtimes all fail closed · 18.8 only the explicit entry point can execute
migrations, asserted structurally on the openers' code.

Measured on this host on 2026-10-06 against `SCHEMA_VERSION = 4`: **8 tests, 8 pass, 0 fail, exit 0**
(3036 ms). Every path in that file resolves through `tests/support/portable.ts` into a temp
directory; `data/blackbird.db` is never opened by it.

To read the live bookkeeping without touching it:

```
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('SELECT version,applied_at FROM schema_migrations ORDER BY version').all())"
```
