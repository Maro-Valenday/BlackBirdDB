# MIGRATION — BlackBirdDB FTS 5 v23

Operational instructions for moving an existing database in the **legacy stable SQLite FTS5 edition**.
Everything here describes what `scripts/migrate.ts` actually does; the commands and
the output blocks are real runs.

> **Project status:** this guide belongs to BlackBirdDB FTS 5 v23, the older stable line. Current BlackBirdDB development has moved to a separate Rust-based implementation; this repository does not contain that implementation.
>
> **Version labels are separate:** “FTS 5 v23” is the edition label, while the checked-in code currently uses SQLite `SCHEMA_VERSION = 23`. Do not interpret the edition label as a database schema version.


> ## Read this before anything else
>
> **The current schema is v23.** `src/core/store.ts` exports `SCHEMA_VERSION = 23`.
> V23 adds revision-aware context dependency, invalidation, lease, and durable
> delivery tables on top of the V22 exchange tables; migrate with
> the explicit backup procedure below before opening the default Lite/UI path.
> The `version` field in `package.json` is the *package* version and has nothing to
> do with the schema version — reading `0.3.0` there and concluding your database is
> current is exactly the mistake this note exists to prevent.
>
> Sections 1–13 below document historical v1 → v2 behavior and remain accurate
> as historical records. The later historical section documents v3 → v9. The
> current checkout continues through v23; use the migration command below and
> verify the emitted plan instead of treating those historical sections as the
> current endpoint.
>
> If opening your file fails with `SCHEMA_MIGRATION_REQUIRED`, read section 0
> (the procedure) and then section 14 (what it will actually apply).
>
> Do not trust this document for the current state — ask the code:
>
> ```powershell
> node --input-type=module -e "import {MIGRATIONS,SCHEMA_VERSION} from './src/core/store.ts'; console.log('schema', SCHEMA_VERSION); for (const m of MIGRATIONS) console.log(m.version, m.name)"
> ```

---

## 0. The short version

**A backup must be taken and verified before you apply the migration.** The tool
does this for you and refuses to continue if the backup does not check out, but
"the tool took a backup" is not the same as "you have a restore point you would
still want after something goes wrong". Keep the backup file somewhere that is not
the database directory, and confirm you can see it.

1. Stop the BlackBirdDB MCP server, or put OpenCode in a state where it is not
   holding the database. The tool cannot detect another process's handle and does
   not pretend to.
2. Dry run, to see the plan and write nothing:

   ```
   node scripts/migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\pre-v23.db --dry-run
   ```

3. Apply, which backs up, verifies the backup, migrates, and reports before/after
   counts:

   ```
   node scripts/migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\pre-v23.db --json
   ```

4. Read the `stage: verify-backup` block. All four checks must read `[ok]`.
5. Start the server again. It now opens the migrated database normally.

   Step 3 is not optional and nothing applies the migration for you. Ordinary
   runtime never performs DDL: if you skip it, the server refuses to open the
   file with `SCHEMA_MIGRATION_REQUIRED` and tells you to run this command.
   See `docs/MIGRATION-SAFETY.md`.

---

## 1. What changes

Migration `2`, named `v2_stability_candidates_telemetry`:

| change | kind |
|---|---|
| `records.stability TEXT NOT NULL DEFAULT 'normal'` | new column |
| `records.source TEXT` | new column, **no default** |
| `knowledge_candidates` + `idx_candidates_project` | new table + index |
| `search_telemetry` + `idx_telemetry_at` | new table + index |
| `idx_records_stability` on `(stability, updated_at)` | new index |
| every v1 column, every existing row | **untouched** |
| `records_fts`, its three sync triggers | **untouched** |

Two decisions worth knowing before you run anything:

- **`source` has no default.** A pre-2.0 row reads back as `NULL`, which means
  "not recorded" — the truth. Defaulting it would invent provenance nobody stated.
- **There is no `confidence` column and no `scope` column, and that is deliberate.**
  Confidence is derived at ranking time from columns that are stored. Scope is
  `project === "OpenCode-Global"` and nothing else, so project isolation has exactly
  one source of truth.

Nothing is rewritten and nothing is deleted. A v1 row keeps its `id`, `status`,
`supersedes`, `superseded_by`, `content_hash`, `created_at` and `updated_at` byte for
byte; the row-identity check below proves it rather than asserting it.

---

## 2. Command reference

### Flags

| flag | takes a value | required | meaning |
|---|---|---|---|
| `--db <path>` | yes | yes | the database file to migrate. Created if absent, which makes a fresh install take the same path |
| `--backup <path>` | yes | yes | where the pre-migration backup is written. **The target must not already exist** |
| `--dry-run` | no | no | report the plan and **write nothing at all — not even the backup file** |
| `--json` | no | no | print one machine-readable JSON object instead of the human report |
| `--help`, `-h` | no | no | print usage and exit 0 |

Both `--flag value` and `--flag=value` are accepted.

`--backup` is required for both apply **and** dry-run. The backup step cannot be
skipped by any invocation, because a tool whose backup step can be skipped is not a
tool that backs up.

### Exit codes

| code | meaning |
|---|---|
| `0` | success |
| `1` | a **stage** failed; the failing stage is named in the output |
| `2` | the invocation itself is wrong (missing or unknown flag) |

The stage names you will see are `validate`, `plan`, `backup`, `verify-backup`,
`migrate`, and `report`. A failed stage returns `MIGRATION_FAILED_RECOVERY_REQUIRED`;
the target is not automatically replaced from the backup.

---

## 3. Backup

The backup is taken with **`VACUUM INTO`**, never with a file copy of the `.db`. A
plain file copy of a WAL-mode database captures neither the `-wal` sidecar nor a
consistent snapshot of the pages; `VACUUM INTO` produces a single self-contained
file with no sidecars of its own, which is exactly what a restore needs.

**BlackBirdDB does not guarantee secret redaction.** Migrating a database neither
scrubs it nor is blocked by it. If a credential was ever written into a record's
`title`, `body`, `meta` or `evidence`, it is still there in plaintext after the
migration, and the backup is a **second** unredacted copy of it. Treat the backup file
with the same care as the database, and do not park it somewhere less protected.

Three properties of the backup step:

- It runs **before** `migrate()` is called, so a verified copy of the pre-migration
  state always exists.
- **An existing backup target is never overwritten.** The tool fails with
  `BACKUP_TARGET_EXISTS` and says so: "this tool does not delete a backup you may
  still need". Move the old one aside or choose another path.
- On a fresh install the backup step still runs. `--dry-run` is the only thing that
  skips it, and `--dry-run` writes nothing.

The tool never takes a hash of the backup as its proof of correctness. A hash would
stop being meaningful the moment the two files are legitimately different, and a
backup taken *before* a migration must correctly report a difference against a
database that has since been migrated. So verification is semantic.

---

## 4. Verification — four independent checks

After the backup is written it is opened read-only and compared against the live
database on **four** axes, because each covers a failure the others cannot:

| check | what it catches |
|---|---|
| `per-table-counts` | a missing or extra table, or a row that was never written. Compares `COUNT(*)` over the union of both schemas |
| `records-row-identity` | an edited body at an unchanged row count — full-tuple identity of `records`, every v1 column, ordered by `id`. Check 1 cannot see this |
| `records-aggregate` | a cheap second opinion on totals and spreads, independently of the row-by-row comparison |
| `sqlite-master` | an index, trigger or column that exists on one side only |

**If any check fails, nothing is migrated.** The tool closes the handle, reports
`BACKUP_VERIFY_FAILED` with the specific differences, and stops.

Real output from applying to a 3-record v1 database whose schema included the v1 FTS5
sync triggers and a populated index:

```
stage: backup
  VACUUM INTO -> D:\TEMP\...\pre-v2b.db (36864 bytes)

stage: verify-backup
  [ok] per-table-counts: 7 tables compared, 0 differ
  [ok] records-row-identity: 3 rows compared on all 13 v1 columns
  [ok] records-aggregate: aggregate tuples agree
  [ok] sqlite-master: 12 live objects vs 12 backup objects
```

Read this block. Four `[ok]` lines is the condition for proceeding; one `[FAIL]`
means the restore point is not trustworthy and the migration did not run.

---

## 5. Before/after counts

The `stage: report` block is a per-table row count taken **before** and **after**, so
a migration that silently lost rows cannot report success. Real output:

```
stage: report
TABLE                    BEFORE  AFTER
knowledge_candidates          0      0
records                       3      3
records_fts                   3      3
records_fts_config            1      1
records_fts_data              3      3
records_fts_docsize           3      3
records_fts_idx               1      1
schema_migrations             1      2
search_telemetry              0      0
sqlite_sequence               0      0

  created by this migration:
    index:idx_candidates_project
    index:idx_records_stability
    index:idx_telemetry_at
    index:sqlite_autoindex_knowledge_candidates_1
    table:knowledge_candidates
    table:search_telemetry
    table:sqlite_sequence
```

The three things to check here:

- **`records` is unchanged.** Before must equal after. If it does not, stop.
- **`schema_migrations` goes 1 to 2** (or whatever the current count is, plus the
  migrations applied). The count, not the version, is the invariant: reopening must
  not insert a duplicate row.
- **`records_fts` and its shadow tables are unchanged.** They are listed because they
  are real tables, and their counts holding steady is the visible sign that the
  external-content FTS5 index was not disturbed by the `ALTER TABLE`.

The `created by this migration` list is the object diff — everything that did not
exist before. Anything unexpected in that list is a reason to investigate before
carrying on.

---

## 6. Idempotency

**Running the migration twice applies nothing.** Real second run against the same
database:

```
BlackBirdDB migration: apply
  schema version: 2 -> 2

stage: plan
  nothing pending: this database already has every migration this build knows

stage: migrate
  applied: []
  already applied: [1, 2]
```

Note that the second run still takes and verifies a fresh backup — the backup step is
not conditional on there being work to do.

Three independent reasons the migration is safe to replay:

1. `migrate()` runs one transaction **per migration**, and SQLite DDL is transactional,
   so this caller cannot half-apply migration 2.
2. `schema_migrations` holds one row per version, so it cannot represent a *partial*
   application. That is precisely why the migration does not trust it alone: DDL
   applied outside this array — hand-run SQL, a restored backup, a future
   non-transactional caller — leaves the columns in place with no bookkeeping row.
3. `ALTER TABLE ... ADD COLUMN` has **no `IF NOT EXISTS` form in SQLite**, and
   replaying it raises `duplicate column name: stability`. So each statement asks
   `sqlite_master` / `PRAGMA table_info` first and is a no-op when its object already
   exists, and every `CREATE TABLE` / `CREATE INDEX` carries `IF NOT EXISTS`.

This also means a **half-applied** v2 — one where the columns landed but the
bookkeeping row did not — can be finished by simply running the migration again.

---

## 7. Explicit recovery (disposable scope only)

The migration CLI has no `--rollback-from` option. Recovery is a separate,
hash- and identity-confirmed command limited to disposable roots:

The rollback output and bullet points preserved below are historical evidence from
an earlier implementation. They are not instructions for the current CLI; use
`scripts/migration-recovery.ts` above.

```
node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> --dry-run
node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> --apply --confirm-target <canonical-target> --confirm-backup-sha256 <hex> --expected-target-sha256 <hex>
```

```
BlackBirdDB migration: rollback

stage: rollback
  restored from D:\TEMP\...\pre-v2b.db (36864 bytes)
  removed stale sidecars (a leftover WAL would be replayed into the restored file):
    D:\TEMP\...\v1.db-wal
    D:\TEMP\...\v1.db-shm
```

When there is no stale sidecar it says so instead of staying silent:

```
  no stale -wal/-shm sidecar had to be removed
```

What it does:

- Refuses a backup that does not exist (`BACKUP_MISSING`) and refuses a backup that is
  not a SQLite database, both **before** touching the target.
- **Removes any stale `-wal` and `-shm` sidecar** next to the target, and reports each
  one it removed. This step matters: a leftover WAL from the pre-rollback database
  would otherwise be replayed into the restored file and undo the restore.
- Copies the backup over the target.

What it does not do:

- **It does not stop your server.** Another process holding the database open is the
  caller's problem. Stop the MCP server first, or the copy lands underneath a live
  handle.
- **It does not roll back `knowledge_candidates` or `search_telemetry` content.**
  Restoring the file restores everything, because the whole file is replaced — but if
  you instead rolled forward by hand, rows written after the migration would remain.

### Failed migration

If `migrate()` itself throws, `applyMigration` leaves the target and verified
backup in place and returns `MIGRATION_FAILED_RECOVERY_REQUIRED` with an attempt
id and failing stage:

```
status=MIGRATION_FAILED_RECOVERY_REQUIRED
stage=migrate: inspect the target and retain the backup before any explicit recovery.
```

Do not retry blindly. Inspect the target and use the separate disposable-only
recovery workflow only after its ownership, hash, and target identity checks pass.

---

## 8. Worked example (Windows)

Run from the project root. Adjust paths to taste; nothing below touches the live
`data\` directory.

```powershell
# 0. put the backup somewhere that is NOT the database directory
New-Item -ItemType Directory -Force -Path D:\bbdb-backup

# 1. see the plan; writes nothing, not even a backup
node scripts\migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\pre-v2.db --dry-run
#    expect: schema version: N -> 2, and a "pending:" list (or "nothing pending")

# 2. apply: backup -> verify-backup -> migrate -> report
node scripts\migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\pre-v2.db
#    check: four [ok] lines in stage: verify-backup
#    check: records BEFORE == records AFTER
#    check: schema_migrations gained exactly the pending versions

# 3. idempotency: run it again, expect applied: []
node scripts\migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\post-v2.db

# 4. machine-readable output for a script
node scripts\migrate.ts --db ./data/blackbird.db --backup D:\bbdb-backup\pre-v2b.db --json
```

### The `--json` envelope

Success is one object with `ok: true`, `mode`, `db`, `schemaVersionBefore`,
`schemaVersionAfter`, `pending`, `applied`, `alreadyApplied`, `backup`,
`verification`, `counts`, and `createdObjects`.

Failure is one object with `ok: false` and an `error` carrying `code`, `stage` and
`message`:

```json
{
  "ok": false,
  "error": {
    "code": "NOT_SQLITE",
    "stage": "validate",
    "message": "stage=validate: ... is not a SQLite database (its first 16 bytes are not the SQLite header), so it was not opened and nothing was written."
  }
}
```

The human report is written to stdout too, but it is never mixed into a `--json`
run, so a caller can parse stdout unconditionally.

---

## 9. Failure modes you will actually meet

| code | stage | what happened | what to do |
|---|---|---|---|
| `USAGE` | `usage` | missing `--db`, missing `--backup`, or an unknown flag | read the usage text; exit code 2 means nothing was touched |
| `NOT_SQLITE` | `validate` | the file's first 16 bytes are not the SQLite header | you pointed `--db` at the wrong file. **Nothing was opened.** Note this is checked *before* opening, because the SQLite constructor accepts such a file without complaint on this runtime — "it opened" is not a validation |
| `BACKUP_TARGET_EXISTS` | `backup` | the backup path is taken | move the old backup aside or pick another path. The existing backup is never overwritten or deleted |
| `BACKUP_FAILED` | `backup` | `VACUUM INTO` failed | check free space and write permission on the backup directory |
| `BACKUP_MISSING` | `backup` | `VACUUM INTO` reported success but the file is not there | do not retry blindly; the filesystem is not behaving as reported |
| `BACKUP_VERIFY_FAILED` | `verify-backup` | the backup is not a faithful copy | **nothing was migrated.** Read the differences. Investigate before retrying |
| `MIGRATION_FAILED_RECOVERY_REQUIRED` | `migrate` or a later stage | the migration or verification threw | retain the verified backup, inspect the target, and use the explicit disposable recovery command only after its checks pass |

---

## 10. If you do nothing at all

Nothing happens. This is the intended behaviour, and it is the reason this
document exists.

Ordinary runtime never performs DDL. Opening the database does not migrate it,
does not back it up, and does not report on it. A file whose recorded schema
version is behind this build is **opened without being changed** and the open
fails with `SCHEMA_MIGRATION_REQUIRED`, naming the command above as the
remedy. A file written by a *newer* build fails with `SCHEMA_VERSION_TOO_NEW`
instead, because migrating it here would be a downgrade wearing a migration's
clothes. A file whose migration bookkeeping is malformed, gapped, or claims the
current version while a table it needs is missing fails with
`SCHEMA_INCOMPATIBLE` — there is no safe automatic reading of those, so they
need a human. The refusal closes the database handle before throwing, so a
long-running process retrying does not leak one handle per attempt.

The automatic path described in earlier revisions of this document has been
removed. It was not merely inconvenient: on 2026-10-05 a running process on the
development host applied a migration to a live database by itself, with no
migration action, no backup and no review boundary. The SQL was correct and the
data was not corrupted — the defect was that an ordinary process could cause
schema changes at all.

If you are upgrading, run section 0. If you are not, this section is the answer
to "what happens if I ignore all of the above".

---

## 11. Verifying the result yourself

After migrating, these are the checks worth running. They are read-only.

**Use forward slashes inside the JavaScript string literals.** A backslash path like
`'./data/blackbird.db'` is read by JavaScript as an escape sequence — `\b` is a
backspace and `\v` is a vertical tab — so the `node -e` form silently opens the
wrong file and reports `unable to open database file`. The `node scripts\migrate.ts`
commands above are unaffected; PowerShell passes the flag value through verbatim, and
the tool resolves the path itself.

```powershell
# 1. exactly two migrations are recorded, no duplicates
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('SELECT version,applied_at FROM schema_migrations ORDER BY version').all())"

# 2. records is still 15 columns: v1's 13 plus stability and source
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('PRAGMA table_info(records)').all().map(r=>r.name))"

# 3. no dangling supersede reference survived
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('PRAGMA foreign_key_check').all())"

# 4. FTS5 still works after ALTER TABLE — this is the highest-risk item, and
#    'it migrated without error' does not cover it. Replace the term with one
#    you know is in your data.
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('SELECT r.id FROM records_fts JOIN records r ON r.rowid=records_fts.rowid WHERE records_fts MATCH ? LIMIT 5').all('someknownterm'))"

# 5. the whole suite still passes
node --test
```

Expected output, from a real migration of a 3-record v1 database (a faithful v1
schema including the three FTS5 sync triggers and a populated index):

```
# 1  [ { version: 1, applied_at: '2026-09-01T00:00:00.000Z' },
#      { version: 2, applied_at: '...' } ]

# 2  [ 'id', 'kind', 'project', 'session_id', 'title', 'body', 'meta', 'status',
#      'supersedes', 'superseded_by', 'content_hash', 'created_at', 'updated_at',
#      'stability', 'source' ]

# 3  []

# 4  the same ids the same query returned BEFORE the migration
```

Step 4 is the one that matters most, and it was measured rather than argued. On that
fixture, `MATCH 'tokenizer'` returned `r2` before the migration and `r2` after it;
`PRAGMA foreign_key_check` returned `[]`; and an `UPDATE` applied after the migration
re-indexed correctly through the v1 trigger pair — the new term became findable on the
edited row. `ALTER TABLE ADD COLUMN` appends without changing rowids, which is why the
external-content index keeps pointing at the same rows, but only a real `MATCH` query
settles that.

---

## 12. Honest limits of this procedure

- **The tool cannot tell whether another process has the database open.** It says so
  rather than guessing. Stopping the server is your job.
- **Verification compares the backup to the live database at migration time.** It
  proves the backup is faithful. It does not prove the live database was correct
  *before* you started.
- **Explicit recovery is a whole-file replacement.** Rows written between the backup
  and recovery are gone. The recovery CLI requires a disposable scope and explicit
  hash/identity confirmations; production recovery is not supported by that command.
- **A byte-identical hash of a live WAL-mode `.db` is not an integrity signal in
  either direction.** If you want to prove "the database did not change", compare
  per-table counts and row identities against a quiesced copy, not file hashes
  against the live file.

---

## 13. v3 → v9

This section was missing, and its absence was the trap: a database needing v6–v9
read section 1's table, concluded it wanted two columns and two tables, and got no
warning that seven further migrations existed.

### 13.1 What each version actually does

`SCHEMA_VERSION` is **9**. The full list is `MIGRATIONS` in `src/core/store.ts`:
v1 and v2 are inline there, v3 and v4 live in `migrate-v3.ts`, and v5–v9 in
`migrate-v5.ts` … `migrate-v9.ts`, appended to the array at `store.ts:306-312`.

| v | name | what it applies | touches `records`? |
|---|---|---|---|
| 1 | `records_and_fts5` | `records`, its indexes, the external-content `records_fts` and the three sync triggers | it creates them |
| 2 | `v2_stability_candidates_telemetry` | `records.stability`, `records.source`; `knowledge_candidates`; `search_telemetry` | two guarded columns |
| 3 | `v3_cluster_side_tables` | `record_meta`, `record_provenance`, `record_links`, `session_state`, `request_traces`, `prompt_records`, `eval_runs`, `eval_results`, `eval_scores` | no |
| 4 | `v4_eval_child_foreign_keys` | **rebuilds** `eval_results` and `eval_scores` to carry `run_id` FK → `eval_runs` `ON DELETE CASCADE`; orphans are dropped | no |
| 5 | `sync_state` | `central_sync_state`, `local_memory_state` | no |
| 6 | `sqlite_remote_sync` | `bb_node_identity`, `bb_change_log`, `bb_tombstones`, `bb_sync_conflicts` + 4 indexes | no |
| 7 | `sync_peer_cursors` | `central_sync_state.remote_cursor`, `.pushed_cursor` (guarded, `NOT NULL DEFAULT '0'`) | no |
| 8 | `sync_peer_cursor_state` | `bb_sync_peer_cursors` | no |
| 9 | `sync_event_metadata` | `bb_change_log.metadata_json` (guarded) | no |

Two things worth stating plainly, because they are what you are actually buying
when you run this:

- **v4 is the only one of v3–v9 that rewrites an existing table.** It copies
  `eval_results` and `eval_scores` through a temp table to add a constraint. Both
  were empty on the database this was measured on, so nothing was copied there,
  but on a populated database v4 moves rows. `records` is never a participant.
- **v6–v9 are purely additive.** Every statement in them is
  `CREATE TABLE/INDEX IF NOT EXISTS` or a `PRAGMA`-guarded `ADD COLUMN`. There is
  no `DROP`, `UPDATE` or `DELETE` in any of the four.

v7 and v9 both carry a default and no default respectively, on purpose, and both
are guarded the same way: `ALTER TABLE … ADD COLUMN` has no `IF NOT EXISTS` form
in SQLite, so replaying it raises `duplicate column name`, and each statement asks
`PRAGMA table_info` first.

### 13.2 A real v5 → v9 run

Recorded example from 2026-10-14 against a v5 database with 191 records. The paths are relative examples; keep the backup directory outside tracked source files.
The counts are included because a `0 differ` line you have not
seen is not a check.

```
node scripts/migrate.ts --db ./data/blackbird.db --backup ../bbdb-backups/pre-v9.db --dry-run
```

```
  schema version: 5 -> 9
  pending: 6 sqlite_remote_sync / 7 sync_peer_cursors / 8 sync_peer_cursor_state / 9 sync_event_metadata
```

```
node scripts/migrate.ts --db ./data/blackbird.db --backup ../bbdb-backups/pre-v9.db
```

```
stage: backup
  VACUUM INTO -> ../bbdb-backups/pre-v9.db (1204224 bytes)

stage: verify-backup
  [ok] per-table-counts: 21 tables compared, 0 differ
  [ok] records-row-identity: 191 rows compared on all 13 v1 columns
  [ok] records-aggregate: aggregate tuples agree
  [ok] sqlite-master: 48 live objects vs 48 backup objects

stage: migrate
  applied: [6, 7, 8, 9]
  already applied: [1, 2, 3, 4, 5]
```

In `stage: report`, `records` reads `191 191`, `records_fts` reads `191 191`, the
FTS shadow tables hold steady, and `schema_migrations` goes `5 9`. The
`created by this migration` list contains the five v6 tables and their autoindexes
and nothing else — an unexpected entry there is a reason to stop and investigate.

A second run reports `nothing pending` and `applied: []`. That is the idempotency
check from section 6, and it still takes and verifies a fresh backup.

**No server restart was needed here.** Section 12 says the tool cannot see another
process's handle, and that remains true. It did not matter in this case for a
specific reason: `store.ts` *closes the handle before throwing* when it refuses a
file, so the MCP server that reports `SCHEMA_MIGRATION_REQUIRED` is not holding the
database open. Confirm `-wal` is 0 bytes before you rely on that, rather than
assuming it.

### 13.3 Checking the result yourself

The migrate tool reports on its own backup; it does not prove the pre-migration
data was *correct*, only that the copy was faithful. For a stronger check, hash
the records yourself before and after and compare:

```powershell
node -e "const{DatabaseSync}=require('node:sqlite');const{createHash}=require('node:crypto');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});const h=createHash('sha256');for(const r of d.prepare('SELECT * FROM records ORDER BY id').all())h.update(JSON.stringify(r)+' ');console.log(h.digest('hex'))"
```

The same value before and after is the real no-data-loss evidence:

```
4800befb2cfb8b27df4f368c9770aaf85db68b3e536350dca43ef3119bf71fc9   (before)
4800befb2cfb8b27df4f368c9770aaf85db68b3e536350dca43ef3119bf71fc9   (after)
```

Then the section 11 checks still apply unchanged — FTS5 surviving the `ALTER
TABLE` is still the item most worth running by hand:

```powershell
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('PRAGMA foreign_key_check').all())"
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/blackbird.db',{readOnly:true});console.log(d.prepare('SELECT r.id FROM records_fts JOIN records r ON r.rowid=records_fts.rowid WHERE records_fts MATCH ? LIMIT 5').all('overseer'))"
```

## 14. Current V23 production result (2026-11-28)

The configured production database was migrated once with the existing
backup-gated CLI after the `GLOBAL_IDENTITY_REQUIRED` schema mismatch was
identified. The operation returned schema `22 -> 23`, migration `23`, and
`BEGIN IMMEDIATE` with `lockWaitMs=0`.

The verified backup is:

`backups/blackbird-pre-v23.db`

Verification reported `93` tables with `0 differ`, `256` matching record
identities, matching aggregates, and matching `sqlite_master` counts (`297` vs
`297`). Read-only post-migration checks returned contiguous migrations through
`23`, `PRAGMA integrity_check = ok`, an empty `PRAGMA foreign_key_check`, and
all seven V23 tables. The live proxy remained running during verification; no
repeat migration or restart is required for this result.

The migration fixes the schema prerequisite for global identity registration.
A fresh Codex lifecycle event is still required to establish the active session
binding. This migration result does not claim that a model request was accepted
or that the model consumed the context. `DB-02` remains `NOT MEASURED` for the
separate historical AI Panic byte-identity question.
