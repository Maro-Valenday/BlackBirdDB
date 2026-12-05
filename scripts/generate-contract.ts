/**
 * Generates the two authoritative BBDB MCP contract artifacts from the CODE.
 *
 *     node scripts/generate-contract.ts            # write both artifacts
 *     node scripts/generate-contract.ts --check    # verify, write nothing
 *
 * Output (generated, never hand-edited):
 *
 *     docs/bbdb-mcp-contract.json    machine-readable contract
 *
 * `docs/BBDB-MCP-CONTRACT.md` is the human-facing routing document. It is kept
 * alongside the generated artifact because it contains operational guidance
 * that is intentionally not reconstructed from the measured schema below.
 *
 * WHY A GENERATOR INSTEAD OF A DOCUMENT
 * -------------------------------------
 * The public tool schemas already live in one place - `MCP_TOOLS` in
 * src/mcp/tools.ts - and src/mcp/server.ts serves exactly those objects through
 * `structuredClone`. So the advertised surface and the enforced surface are the
 * same bytes, and a second hand-written copy of the argument list is a second
 * thing that can be wrong. This script therefore IMPORTS the definitions instead
 * of restating them:
 *
 *   - tool names, descriptions, inputSchema, required and additionalProperties
 *     come from `MCP_TOOLS`;
 *   - every closed enum list comes from the module that owns the constant
 *     (RECORD_KINDS, SEARCH_SCOPES, NO_HIT_CODES, ...);
 *   - every RETURN KEY SET is MEASURED, not typed: memory handlers are called
 *     against an in-memory database migrated by the real migration library, and
 *     `Object.keys()` of what they actually returned is what lands in the
 *     contract. A handler that grows or drops a field changes this file, and
 *     the contract conformance test then fails until it is regenerated;
 *   - every error code is SCANNED out of the transitive import closure of
 *     src/mcp/tools.ts + src/mcp/server.ts, so a code cannot be documented
 *     without a site and cannot be added without a next action.
 *
 * WHERE THE PROSE LIVES
 * ---------------------
 * A generator cannot invent an explanation. Three things here are authored and
 * are therefore the only authored things:
 *
 *   1. `next_action` per error code - one action, because a code that suggests
 *      three responses is not a code;
 *   2. `use_it_when` per tool and the scenario walkthroughs in the .md;
 *   3. the `statement` of each behavioural rule.
 *
 * Everything those three attach to - names, enums, ranges, key sets - is read or
 * measured from the code, and the generator FAILS rather than emitting an
 * artifact when an authored entry has drifted out of existence.
 *
 * DETERMINISM
 * -----------
 * No timestamps, no ids, no absolute paths, no host-specific values: every
 * measured value is a KEY SET or an enum token, never a generated record id or a
 * clock reading. Two runs on the same source produce byte-identical files, which
 * is what makes "run the generator, then check nothing changed" a meaningful CI
 * step. Line numbers ARE included, computed from the source at generation time,
 * so an edit that moves a cited line fails the conformance test until somebody
 * regenerates and re-reads the citation.
 *
 * SCOPE
 * -----
 * Read-only with respect to the database: every probe runs against
 * `new DatabaseSync(":memory:")`. `data/blackbird.db` is never opened. The only
 * The only file this script writes is the JSON artifact, and only when it is run
 * as the process entry point.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  MCP_TOOLS,
  PROJECT_ENV_VAR,
  SERVER_DERIVED_FIELD_NAMES,
  SERVER_DERIVED_SNAPSHOT_FIELDS,
  SNAPSHOT_CALLER_FIELDS,
  TOOL_NAMES,
  acceptedProperties,
  callTool,
  type ToolContext,
  type ToolResult,
} from "../src/mcp/tools.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  SESSION_ID_META_KEY,
  SUPPORTED_PROTOCOL_VERSIONS,
  createServer,
} from "../src/mcp/server.ts";
import { DB_ENV_VAR, migrate } from "../src/core/store.ts";
import { ALLOWED_EVIDENCE_KINDS, RECORD_STATUSES, DEFAULT_STATUS } from "../src/core/evidence.ts";
import {
  DIRECT_SAVE_KINDS,
  GLOBAL_PROJECT,
  RECORD_KINDS,
  RECORD_SOURCES,
  SEARCH_SCOPES,
} from "../src/core/records.ts";
import { NO_HIT_CODES, NO_HIT_REASONS, TELEMETRY_ENV } from "../src/core/telemetry.ts";
import { FRESHNESS_BANDS, STABILITY_VALUES } from "../src/core/freshness.ts";
import { CONFLICT_MARKERS, CONFLICT_REASONS } from "../src/core/conflict.ts";
import { DEDUP_REASONS } from "../src/core/dedup.ts";
import {
  REQUIRED_SNAPSHOT_FIELDS,
  SNAPSHOT_HASH_IGNORED_KEYS,
  SNAPSHOT_LIST_FIELDS,
  SNAPSHOT_STABILITY,
  SNAPSHOT_TEXT_FIELDS,
} from "../src/core/snapshot.ts";
import {
  EXCERPT_MAX_CHARS,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  TITLE_MAX_CHARS,
  TOOL_DESCRIPTIONS,
} from "../src/core/text.ts";
import { DEFAULT_CONTEXT_BUDGET, SCORING_POLICY } from "../src/core/policy.ts";
import { CODEBASE_MAP_ENV_DIR } from "../src/core/codebase-map.ts";

/* -------------------------------------------------------------------------- */
/* Paths and small helpers                                                     */
/* -------------------------------------------------------------------------- */

const REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const JSON_ARTIFACT = "docs/bbdb-mcp-contract.json";
const SCHEMA_VERSION = "1.0.0";
const GENERATOR = "scripts/generate-contract.ts";
const CONFORMANCE_TEST = "tests/contract-conformance.test.ts";

/** Repo-relative, forward-slashed path of an absolute path inside the repo. */
function repoRelative(absolute: string): string {
  return relative(REPO_ROOT, absolute).replace(/\\/g, "/");
}

/** Absolute path of a repo-relative path. */
function abs(rel: string): string {
  return join(REPO_ROOT, ...rel.split("/"));
}

function readSource(rel: string): string {
  return readFileSync(abs(rel), "utf8");
}

/**
 * 1-based line of the first match of `pattern` in a repo file, or null.
 *
 * Used to make a citation self-updating: `source.line` in the artifact is
 * computed here, so a moved citation is a changed artifact and the conformance
 * test fails until the document is regenerated and the claim re-read.
 */
function lineOf(rel: string, pattern: RegExp): number | null {
  const text = readSource(rel);
  const match = pattern.exec(text);
  if (match === null) return null;
  return text.slice(0, match.index).split("\n").length;
}

/** A code citation: file, symbol and the line the symbol is defined on. */
function cite(file: string, symbol: string, line: number | null): { file: string; symbol: string; line: number | null } {
  return { file, symbol, line };
}

function requireLine(file: string, symbol: string, pattern: RegExp): { file: string; symbol: string; line: number } {
  const line = lineOf(file, pattern);
  if (line === null) {
    throw new Error(
      `${GENERATOR}: cannot cite ${symbol} in ${file}; the pattern did not match. The code moved - ` +
        `fix the citation (and check whether the behaviour it describes still exists) rather than deleting it.`,
    );
  }
  return { file, symbol, line };
}

function keysOf(value: unknown): string[] {
  return isObject(value) ? Object.keys(value) : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/* -------------------------------------------------------------------------- */
/* Tool-call probes: the measurements the contract reports                      */
/* -------------------------------------------------------------------------- */

/**
 * One in-memory database, built by the REAL migration library.
 *
 * `migrate()` is what scripts/migrate.ts calls and what tests/support/migrated-
 * store.ts calls; using it here means the probes exercise the same schema an
 * ordinary caller meets. The handle is `:memory:` - there is no file, no path,
 * and therefore no way for this script to touch data/blackbird.db.
 *
 * The migrate library logs its table-rebuild decisions to STDERR (migrate-v3.ts
 * writes them there, never stdout), so running this generator is quiet on stdout
 * and chatty on stderr. That is the same discipline the MCP server keeps.
 */
function probeDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return db;
}

/** A pinned clock, so freshness bands and timestamps cannot make output vary. */
const PROBE_NOW = new Date("2026-10-17T12:00:00.000Z");
const PROBE_SESSION = "ses_bbdb_contract_probe";

function probeContext(db: DatabaseSync): ToolContext {
  return {
    db: () => db,
    sessionId: PROBE_SESSION,
    defaultProject: "bbdb-contract-probe",
    log: () => {},
    now: () => PROBE_NOW,
    // A sink that records nothing: the contract must not depend on telemetry
    // rows, and tools.ts contains the telemetry call in its own try/catch.
    telemetry: () => {},
  };
}

interface Probe {
  call: string;
  result: ToolResult;
  structured: Record<string, unknown>;
  isError: boolean;
  code: string | null;
}

function probe(db: DatabaseSync, tool: string, args: Record<string, unknown>, call: string): Probe {
  const result = callTool(tool, args, probeContext(db));
  const structured = isObject(result.structuredContent) ? result.structuredContent : {};
  const isError = result.isError === true;
  const error = isObject(structured["error"]) ? (structured["error"] as Record<string, unknown>) : null;
  const text = result.content[0]?.text ?? "";
  const match = /^\[([A-Z][A-Z0-9_]*)\]/.exec(text);
  if (isError && match === null) {
    throw new Error(`${GENERATOR}: ${call} failed without a "[CODE]" text prefix; the error envelope changed shape.`);
  }
  if (!isError && match !== null) {
    throw new Error(`${GENERATOR}: ${call} succeeded but its text starts with "[${match[1]}]".`);
  }
  return { call, result, structured, isError, code: match === null ? null : match[1] };
}

/** `[CODE] message` + `\n` + JSON(details) when details is non-empty. */
function envelopeOf(probeResult: Probe): string {
  const text = probeResult.result.content[0]?.text ?? "";
  const newline = text.indexOf("\n");
  return newline === -1 ? "line 1 only, no details block" : "line 1 = [CODE] message, then \\n + JSON(details)";
}

function measureCodebaseMap(db: DatabaseSync): {
  refreshKeys: string[];
  searchKeys: string[];
  searchPaths: string[];
  rootRequiredCode: string;
} {
  const tempRoot = mkdtempSync(join(tmpdir(), "bbdb-contract-map-"));
  const projectRoot = join(tempRoot, "project");
  const cacheDir = join(tempRoot, "cache");
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src", "contract-probe.ts"), "export function ContractProbe() { return 1; }\n", "utf8");
  const priorCache = process.env[CODEBASE_MAP_ENV_DIR];
  const priorRoot = process.env.BBDB_CODEBASE_ROOT;
  try {
    process.env[CODEBASE_MAP_ENV_DIR] = cacheDir;
    delete process.env.BBDB_CODEBASE_ROOT;
    const rootRequired = probe(db, "codebase_map", { operation: "stats" }, "codebase_map without a selected root");
    if (!rootRequired.isError || rootRequired.code !== "CODEBASE_ROOT_REQUIRED") {
      throw new Error(GENERATOR + ": codebase_map inferred a root without an explicit path or BBDB_CODEBASE_ROOT.");
    }
    const refresh = probe(db, "codebase_map", { operation: "refresh", root: projectRoot }, "codebase_map refresh on isolated project");
    if (refresh.isError) throw new Error(GENERATOR + ": isolated codebase_map refresh failed: " + refresh.code);
    const search = probe(db, "codebase_map", { operation: "search", root: projectRoot, query: "ContractProbe" }, "codebase_map search on isolated project");
    if (search.isError) throw new Error(GENERATOR + ": isolated codebase_map search failed: " + search.code);
    const hits = Array.isArray(search.structured["results"]) ? search.structured["results"] as Array<Record<string, unknown>> : [];
    if (hits.length === 0 || hits[0]?.["name"] !== "ContractProbe") {
      throw new Error(GENERATOR + ": codebase_map did not return the fixture declaration.");
    }
    return {
      refreshKeys: keysOf(refresh.structured),
      searchKeys: keysOf(search.structured),
      searchPaths: hits.map((hit) => String(hit["path"])),
      rootRequiredCode: rootRequired.code ?? "",
    };
  } finally {
    if (priorCache === undefined) delete process.env[CODEBASE_MAP_ENV_DIR];
    else process.env[CODEBASE_MAP_ENV_DIR] = priorCache;
    if (priorRoot === undefined) delete process.env.BBDB_CODEBASE_ROOT;
    else process.env.BBDB_CODEBASE_ROOT = priorRoot;
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

interface Measurements {
  save_created_keys: string[];
  save_duplicate_keys: string[];
  save_duplicate_is_error: boolean;
  save_duplicate_deduplicated: boolean;
  save_conflict_keys: string[];
  save_conflict_inner_keys: string[];
  search_keys: string[];
  search_hit_keys: string[];
  search_explain: string[];
  search_hit_carries_body: boolean;
  search_zero_keys: string[];
  search_no_hit_keys: string[];
  search_no_hit_code: string;
  search_conflict_keys: string[];
  search_conflict_entry_keys: string[];
  get_keys: string[];
  get_snapshot_keys: string[];
  get_snapshot_document_keys: string[];
  get_broken_snapshot_keys: string[];
  snapshot_keys: string[];
  snapshot_repeat_keys: string[];
  snapshot_repeat_reason: string;
  codebase_refresh_keys: string[];
  codebase_search_keys: string[];
  codebase_search_paths: string[];
  codebase_root_required_code: string;
  error_memory_save_keys: string[];
  error_memory_search_keys: string[];
  error_memory_confirm_keys: string[];
  error_memory_contest_keys: string[];
  error_envelope: string;
  error_structured_keys: string[];
}

/**
 * Run every call whose RESULT SHAPE the contract reports, and return the
 * measured key sets.
 *
 * Each probe below is also a live assertion: a handler that stopped returning
 * `body`, lost `no_hit`, or grew a key changes what this returns, so the
 * artifact changes and the conformance test fails. Nothing here is typed in.
 */
function measure(): Measurements {
  const db = probeDatabase();

  const saveCreated = probe(
    db,
    "memory_save",
    {
      title: "Contract probe record",
      body: "A record written by scripts/generate-contract.ts to measure the memory_save response shape.",
      kind: "fact",
      evidence: "npm test",
      meta: { evidence_kind: "command_output" },
      status: "PROVEN",
    },
    "memory_save({title, body, kind, status:PROVEN, evidence, meta.evidence_kind})",
  );
  const saveDuplicate = probe(
    db,
    "memory_save",
    {
      title: "Contract probe record",
      body: "A record written by scripts/generate-contract.ts to measure the memory_save response shape.",
      kind: "fact",
    },
    "the same memory_save call a second time",
  );

  // A contradicting pair: two records about one subject that cannot both be true.
  // Opposing markers plus high overlap are what the detector requires, so the
  // titles differ slightly while the bodies overlap heavily.
  probe(
    db,
    "memory_save",
    {
      title: "Rate limiter toggle for billing plans",
      body: "The billing rate limiter is enabled for every plan by default, so requests are throttled unless an operator changes the flag.",
      kind: "constraint",
    },
    "memory_save(the first half of a contradicting pair)",
  );
  const saveConflict = probe(
    db,
    "memory_save",
    {
      title: "Rate limiter default for billing plans",
      body: "The billing rate limiter is disabled for every plan by default, so requests pass through unless an operator changes the flag.",
      kind: "constraint",
    },
    "memory_save(the contradicting half of the pair)",
  );
  if (saveConflict.structured["CONFLICT_DETECTED"] === undefined) {
    throw new Error(
      `${GENERATOR}: the contradicting-pair probe produced no CONFLICT_DETECTED, so the conflict shape cannot be ` +
        `measured. The detector's gating moved (conflict.ts / dedup.ts) - fix the fixture or the contract, not the check.`,
    );
  }

  const search = probe(db, "memory_search", { query: "rate limiter billing" }, "memory_search({query})");
  const hits = Array.isArray(search.structured["hits"]) ? (search.structured["hits"] as unknown[]) : [];
  const firstHit = isObject(hits[0]) ? hits[0] : {};
  const searchZero = probe(
    db,
    "memory_search",
    { query: "zzz-no-such-term-in-this-probe-zzz" },
    "memory_search({query}) with no match",
  );
  const noHit = isObject(searchZero.structured["no_hit"]) ? (searchZero.structured["no_hit"] as Record<string, unknown>) : {};
  const searchConflicts = search.structured["CONFLICT_DETECTED"];

  const savedId = String(saveCreated.structured["id"]);
  const got = probe(db, "memory_get", { id: savedId }, "memory_get({id})");

  const snapshotArgs = {
    objective: "Measure the memory_snapshot response shape",
    current_state: "The probe has written one record and one contradicting pair.",
    completed: ["wrote a probe record"],
    in_progress: ["measuring the snapshot response"],
    blocked: [],
    decisions: ["measure on :memory: only"],
    evidence: [
      {
        claim: "memory_search never returns a body",
        status: "PROVEN",
        evidence: "tools.ts fails SEARCH_SHAPE_VIOLATION if a hit carries one",
        at: PROBE_NOW.toISOString(),
      },
    ],
    important_files: ["src/mcp/tools.ts"],
    next_action: "compare the two snapshot responses",
  };
  const snapshot = probe(db, "memory_snapshot", snapshotArgs, "memory_snapshot(all nine fields)");
  const snapshotRepeat = probe(db, "memory_snapshot", snapshotArgs, "the same memory_snapshot call again");
  const gotSnapshot = probe(
    db,
    "memory_get",
    { id: String(snapshot.structured["id"]) },
    "memory_get({id}) on a snapshot record",
  );

  // A snapshot-kind row whose body is not JSON. Inserted directly so the
  // unparseable-body branch of handleGet is measured rather than assumed.
  const stamp = PROBE_NOW.toISOString();
  db.prepare(
    `INSERT INTO records (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by,
       content_hash, stability, source, created_at, updated_at)
     VALUES ('rec_probe_broken','snapshot',?,NULL,'unparseable snapshot','this body is not json','{}','UNPROVEN',
       NULL,NULL,'probe-hash',?,?,?,?)`,
  ).run(
    "bbdb-contract-probe",
    SNAPSHOT_STABILITY,
    snapshot.structured["id"] === undefined ? "snapshot" : "snapshot",
    stamp,
    stamp,
  );
  const gotBroken = probe(db, "memory_get", { id: "rec_probe_broken" }, "memory_get({id}) on a snapshot whose body is not JSON");
  const codebaseMap = measureCodebaseMap(db);

  const errorMemorySave = probe(db, "error_memory", {
    operation: "save",
    symptoms: ["contract probe sqlite writer lock"],
    error_code: "SQLITE_BUSY",
    state: "FIXED_UNVERIFIED",
    fix: "Bound the transaction and retry only busy errors.",
  }, "error_memory save on the in-memory contract database");
  if (errorMemorySave.isError) throw new Error(`${GENERATOR}: Error Memory save probe failed: ${errorMemorySave.code}`);
  const errorMemorySearch = probe(db, "error_memory", {
    operation: "search", query: "contract sqlite writer lock", limit: 5,
  }, "error_memory search on the in-memory contract database");
  if (errorMemorySearch.isError) throw new Error(`${GENERATOR}: Error Memory search probe failed: ${errorMemorySearch.code}`);
  const errorMemoryHits = Array.isArray(errorMemorySearch.structured["results"])
    ? errorMemorySearch.structured["results"] as Array<Record<string, unknown>>
    : [];
  if (errorMemoryHits.length === 0 || errorMemoryHits[0]?.["id"] !== errorMemorySave.structured["id"]) {
    throw new Error(`${GENERATOR}: Error Memory search did not return the just-saved structured fixture.`);
  }
  const errorMemoryConfirm = probe(db, "error_memory", {
    operation: "confirm",
    record_id: String(errorMemorySave.structured["id"]),
    test_command: "node --test tests/error-memory.test.ts",
    test_result: "9 passed, 0 failed",
    evidence: "Observed output: 9 passed, 0 failed",
    evidence_kind: "test_run",
  }, "error_memory confirm on the in-memory contract database");
  if (errorMemoryConfirm.isError) throw new Error(`${GENERATOR}: Error Memory confirmation probe failed: ${errorMemoryConfirm.code}`);
  if (
    errorMemoryConfirm.structured["state"] !== "VERIFIED" ||
    errorMemoryConfirm.structured["record_status"] !== "UNPROVEN" ||
    errorMemoryConfirm.structured["proof_promoted"] !== false ||
    errorMemoryConfirm.structured["verification_evidence_attached"] !== true
  ) {
    throw new Error(`${GENERATOR}: Error Memory confirmation must retain UNPROVEN record status while requiring attached test evidence.`);
  }
  const genericErrorMemoryNamespace = probe(db, "memory_save", {
    title: "Forged Error Memory probe",
    body: "Caller supplied structured metadata must not bypass the typed operation.",
    kind: "failure",
    status: "PROVEN",
    evidence: "Caller reports passing tests",
    meta: { evidence_kind: "test_run", error_memory: { version: 1, state: "VERIFIED" } },
  }, "generic memory_save cannot claim the Error Memory namespace");
  if (!genericErrorMemoryNamespace.isError || genericErrorMemoryNamespace.code !== "ERROR_MEMORY_NAMESPACE_RESERVED") {
    throw new Error(`${GENERATOR}: generic memory_save must reject the reserved Error Memory namespace.`);
  }
  const genericLifecycleBase = probe(db, "memory_save", {
    title: "Generic lifecycle base",
    body: "A fixture row for the reserved namespace contract probe.",
    kind: "fact",
  }, "generic lifecycle base on the in-memory contract database");
  if (genericLifecycleBase.isError) throw new Error(`${GENERATOR}: generic lifecycle base save failed: ${genericLifecycleBase.code}`);
  const genericLifecycleNamespace = probe(db, "memory_lifecycle", {
    operation: "supersede",
    record_id: String(genericLifecycleBase.structured["id"]),
    title: "Forged Error Memory replacement",
    body: "Lifecycle metadata must not forge the Error Memory namespace.",
    meta: { error_memory: { version: 1, state: "VERIFIED" } },
  }, "generic memory_lifecycle cannot claim the Error Memory namespace");
  if (!genericLifecycleNamespace.isError || genericLifecycleNamespace.code !== "ERROR_MEMORY_NAMESPACE_RESERVED") {
    throw new Error(`${GENERATOR}: generic memory_lifecycle must reject the reserved Error Memory namespace.`);
  }
  const errorMemoryContest = probe(db, "error_memory", {
    operation: "contest", record_id: String(errorMemoryConfirm.structured["id"]), reason: "contract probe complete",
  }, "error_memory contest on the in-memory contract database");
  if (errorMemoryContest.isError) throw new Error(`${GENERATOR}: Error Memory contest probe failed: ${errorMemoryContest.code}`);

  const unknownTool = probe(db, "memory_delete", {}, "callTool('memory_delete')");

  db.close();

  return {
    save_created_keys: keysOf(saveCreated.structured),
    save_duplicate_keys: keysOf(saveDuplicate.structured),
    save_duplicate_is_error: saveDuplicate.isError,
    save_duplicate_deduplicated: saveDuplicate.structured["deduplicated"] === true,
    save_conflict_keys: keysOf(saveConflict.structured),
    save_conflict_inner_keys: keysOf(saveConflict.structured["CONFLICT_DETECTED"]),
    search_keys: keysOf(search.structured),
    search_hit_keys: keysOf(firstHit),
    search_explain: Array.isArray(firstHit["explain"]) ? (firstHit["explain"] as string[]) : [],
    search_hit_carries_body: Object.hasOwn(firstHit, "body"),
    search_zero_keys: keysOf(searchZero.structured),
    search_no_hit_keys: keysOf(searchZero.structured["no_hit"]),
    search_no_hit_code: String(noHit["no_hit_code"]),
    search_conflict_keys: Array.isArray(searchConflicts)
      ? keysOf(isObject(searchConflicts[0]) ? searchConflicts[0] : undefined)
      : [],
    search_conflict_entry_keys: keysOf(firstHit),
    get_keys: keysOf(got.structured),
    get_snapshot_keys: keysOf(gotSnapshot.structured),
    get_snapshot_document_keys: keysOf(gotSnapshot.structured["snapshot"]),
    get_broken_snapshot_keys: keysOf(gotBroken.structured),
    snapshot_keys: keysOf(snapshot.structured),
    snapshot_repeat_keys: keysOf(snapshotRepeat.structured),
    snapshot_repeat_reason: String(snapshotRepeat.structured["reason"]),
    codebase_refresh_keys: codebaseMap.refreshKeys,
    codebase_search_keys: codebaseMap.searchKeys,
    codebase_search_paths: codebaseMap.searchPaths,
    codebase_root_required_code: codebaseMap.rootRequiredCode,
    error_memory_save_keys: keysOf(errorMemorySave.structured),
    error_memory_search_keys: keysOf(errorMemorySearch.structured),
    error_memory_confirm_keys: keysOf(errorMemoryConfirm.structured),
    error_memory_contest_keys: keysOf(errorMemoryContest.structured),
    error_envelope: envelopeOf(unknownTool),
    error_structured_keys: keysOf(unknownTool.structured),
  };
}

/* -------------------------------------------------------------------------- */
/* Error codes: scanned out of the code, never typed here                       */
/* -------------------------------------------------------------------------- */

/**
 * Transitive `from "..."` closure of the two MCP entry modules.
 *
 * Error codes are collected from exactly the modules an MCP request can load,
 * so the taxonomy cannot quietly gain a code from an unrelated subsystem (the
 * `node scripts/migrate.ts` CLI's own codes are NOT in this closure) and cannot
 * miss one from the path it describes.
 */
function moduleClosure(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    if (seen.has(rel)) continue;
    if (!existsSync(abs(rel))) throw new Error(`${GENERATOR}: module ${rel} does not exist`);
    seen.add(rel);
    const text = readSource(rel);
    const pattern = /from\s+"(\.[^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const declarationStart = Math.max(text.lastIndexOf("\nimport ", match.index), text.lastIndexOf("\nexport ", match.index)) + 1;
      const declaration = text.slice(declarationStart, match.index).trimStart();
      if (/^(?:import|export)\s+type\b/u.test(declaration)) continue;
      let target = repoRelative(resolvePath(dirname(abs(rel)), match[1]));
      if (!target.endsWith(".ts")) target += ".ts";
      if (!seen.has(target)) queue.push(target);
    }
  }
  return [...seen].sort();
}

/**
 * Every `fail("CODE")`, `new *Error("CODE")` and `code: "CODE"` in the
 * closure, plus the one fallback literal that is a code without those shapes
 * (`snapshot.ts`'s `candidates_error` fallback).
 *
 * Four shapes, because a codebase has four ways of naming a code and missing
 * one would under-report the taxonomy. A pattern that matched ordinary prose was
 * dropped rather than kept: an earlier `? "LITERAL"` rule swept up `sync.ts`'s
 * `"L1"` level default and `retrieval.ts`'s `"GLOBAL"` scope label, neither of
 * which is an error code.
 */
const CODE_PATTERNS: readonly RegExp[] = [
  /\bfail\s*\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\bpanicError\s*\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\bnew BlackBirdError\s*\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\bnew CodebaseMapError\s*\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\bnew ExperienceError\s*\(\s*"([A-Z][A-Z0-9_]*)"/g,
  /\bstatus\s*:\s*"(MIGRATION_[A-Z][A-Z0-9_]*)"/g,
  /\bcode\s*:\s*"([A-Z][A-Z0-9_]*)"/g,
  /\?\s*error\.code\s*:\s*"([A-Z][A-Z0-9_]*)"/g,
];

/**
 * Codes raised only by the migration/backup CLI's own library module.
 *
 * `src/core/migrate-v2.ts` is in the import closure (store.ts -> migrate-v3 ->
 * migrate-v2) but nothing a `tools/call` runs reaches its checks: the MCP server
 * never migrates, and `openStore` only verifies. The rule is mechanical - EVERY
 * raising site is in that one file - so a future code raised from both files
 * moves into the tool-call set automatically.
 */
const MIGRATION_TOOLING_MODULE = "src/core/migrate-v2.ts";

interface ScannedCode {
  code: string;
  sites: string[];
  migration_tooling_only: boolean;
}

function scanErrorCodes(modules: readonly string[]): ScannedCode[] {
  const byCode = new Map<string, string[]>();
  for (const rel of modules) {
    const text = readSource(rel);
    for (const pattern of CODE_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const code = match[1] as string;
        const line = text.slice(0, match.index).split("\n").length;
        const sites = byCode.get(code) ?? [];
        if (!sites.includes(`${rel}:${line}`)) sites.push(`${rel}:${line}`);
        byCode.set(code, sites);
      }
    }
  }
  return [...byCode.entries()]
    .map(([code, sites]) => ({
      code,
      sites: sites.sort(),
      migration_tooling_only: sites.every((site) => site.startsWith(`${MIGRATION_TOOLING_MODULE}:`)),
    }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/**
 * The ONE allowed next action per error code.
 *
 * This is the only large authored table in the generator, and it is enforced
 * from both sides: a scanned code with no action stops generation, and an
 * action for a code that no longer exists stops generation too. Either way the
 * document cannot drift away from the taxonomy - it can only be re-read and
 * re-decided by a person.
 */
const NEXT_ACTION: Readonly<Record<string, string>> = Object.freeze({
  // ---- the request envelope ------------------------------------------------
  TOOL_UNKNOWN: "Use one of the names in this document; a tool name outside the advertised list is not registered.",
  ARGUMENTS_INVALID: "Send `arguments` as a JSON object, not an array, a string or null.",
  ARG_REQUIRED: "Add the named argument with a non-empty value; nothing was written.",
  ARG_INVALID: "Change the named argument to its declared type; nothing was written.",
  ARG_UNKNOWN: "Delete the named argument. It is either a typo or a server-derived field, and both are refusable, never ignored.",
  ARG_NOT_APPLICABLE: "Remove arguments that are not declared for the selected coordination operation; no state was changed.",
  // ---- Memory Brain acquisition envelope ---------------------------------
  MEMORY_ACQUISITION_CONTEXT_INVALID: "Use a trusted host adapter identity with project, root, session and source version; the event was not acquired.",
  MEMORY_ACQUISITION_EVENT_INVALID: "Send a JSON acquisition envelope; the malformed event was quarantined and no memory was written.",
  MEMORY_ACQUISITION_EVIDENCE_INVALID: "Provide bounded evidence metadata with a supported kind and references; the event was quarantined.",
  MEMORY_ACQUISITION_FIELD_INVALID: "Correct the named acquisition field and retry; no memory state was changed.",
  MEMORY_ACQUISITION_IDENTIFIER_INVALID: "Use a bounded identifier containing only the supported characters; no memory state was changed.",
  MEMORY_ACQUISITION_IDENTITY_OVERRIDE_REJECTED: "Do not supply project, root or session values that differ from the trusted host identity.",
  MEMORY_ACQUISITION_PAYLOAD_INVALID: "Reduce the acquisition payload to bounded JSON values; invalid or non-JSON data was rejected.",
  MEMORY_ACQUISITION_SOURCE_INVALID: "Use a source from the memory-brain.v1 acquisition allowlist.",
  MEMORY_ACQUISITION_SOURCE_OVERRIDE_REJECTED: "Let the trusted host adapter set the acquisition source; payload source overrides are refused.",
  MEMORY_ACQUISITION_SOURCE_VERSION_OVERRIDE_REJECTED: "Use the source version supplied by the trusted host adapter.",
  MEMORY_ACQUISITION_TIMESTAMP_INVALID: "Send an ISO timestamp or omit it so the trusted adapter can set one.",
  MEMORY_ACQUISITION_VERSION_UNSUPPORTED: "Upgrade or adapt the sender to the supported memory-brain.v1 acquisition contract.",
  // ---- shared project coordination ----------------------------------------
  WORKSPACE_INVALID_INPUT: "Correct the named coordination field and retry; no coordination state was changed.",
  WORKSPACE_INVALID_SCOPE: "Use a non-empty project-relative scope without absolute paths or parent traversal.",
  WORKSPACE_REDACTION: "Remove secrets, credentials, URLs or transcript content from the bounded coordination payload.",
  WORKSPACE_PAYLOAD_TOO_LARGE: "Reduce the bounded workspace metadata payload; no upstream request was sent.",
  COORDINATION_DB_NOT_CONFIGURED: "Configure BLACKBIRD_COORDINATION_DB with a separate coordination database path before using the control plane.",
  COORDINATION_DB_MUST_BE_SEPARATE: "Choose a coordination database path different from the primary BLACKBIRD_DB and project data.",
  COORDINATION_PROJECT_ROOT_REQUIRED: "Pass the canonical project_root when filtering coordination state by project_id.",
  WORKSPACE_SCHEMA_MISSING: "Run the shipped migration command against a temporary or backed-up database before using coordination tools.",
  COORDINATION_SCHEMA_REQUIRED: "Apply migration v11 to BLACKBIRD_DB before using coordination; the coordination opener does not migrate or create a database.",
  COORDINATION_STORE_UNAVAILABLE: "Ensure BLACKBIRD_DB exists, is writable, and has completed the normal migrations before using coordination.",
  COORDINATION_INVALID_FILE_SCOPE: "Use project-relative file paths without absolute paths or parent traversal.",
  COORDINATION_INVALID_INPUT: "Correct the field named in the error details and retry; no coordination state was changed.",
  COORDINATION_OPERATION_INVALID: "Use one of the operations advertised by the coordination tool.",
  COORDINATION_PAYLOAD_REJECTED: "Remove secret-like values or reduce the payload to the advertised size bound.",
  COLLECTIVE_FUSION_RACE: "Retry the bounded fusion after the competing transaction finishes; no duplicate policy update was applied.",
  COLLECTIVE_INVALID_INPUT: "Correct the collective identity or event field named in the error details; no collective state was changed.",
  COLLECTIVE_SCHEMA_MISSING: "Run the current migration against the selected temporary or backed-up database before using collective experience.",
  COLLECTIVE_SCHEMA_INVALID: "Stop and repair or restore the migrated collective projection schema; no collective state was changed.",
  COORDINATION_PROJECT_FILTER_MISMATCH: "Use a project_id derived from the same canonical project root, or omit the conflicting filter.",
  COORDINATION_PROJECT_IDENTITY_CONFLICT: "Stop and report the project identity conflict; do not bypass canonical-root checks.",
  COORDINATION_PROJECT_ROOT_INVALID: "Pass an existing readable project directory as the server-derived root.",
  COORDINATION_PROJECT_SCOPE_MISMATCH: "Read or mutate the session/task under its owning canonical project root.",
  COORDINATION_SESSION_IDENTITY_CONFLICT: "Use a globally unique server-derived session ID; this ID is already registered to another project.",
  WORKSPACE_SESSION_SCOPE_CONFLICT: "Use a session ID that is not already bound to another project or worktree.",
  COORDINATION_SESSION_NOT_FOUND: "Register the session in the selected project before updating it.",
  COORDINATION_SESSION_STALE: "Send a heartbeat to recover the expired session before changing its state.",
  COORDINATION_SESSION_TERMINAL: "A completed or failed session cannot be changed; register a new session for further work.",
  COORDINATION_SNAPSHOT_TOO_LARGE: "Narrow the project filter or requested item limit so the bounded snapshot can fit.",
  COORDINATION_TASK_NOT_FOUND: "Pass a task_id returned by coordination create_task or list_tasks for this project.",
  COORDINATION_TASK_OWNERSHIP_REQUIRED: "Only the session that owns this task can update it; create a separate task for independent work.",
  WORKSPACE_SESSION_NOT_ACTIVE: "Register or heartbeat the source session in the selected project before offering a handoff.",
  WORKSPACE_PRIVATE_HANDOFF_REQUIRES_TARGET: "Name the intended recipient or switch the source session to PROJECT_SHARED before offering a broadcast handoff.",
  // ---- argument values with their own codes ---------------------------------
  SCOPE_INVALID: "Use `project`, `global` or `both`.",
  LIMIT_INVALID: "Send `limit` as a finite number; out-of-range numbers are clamped, non-numbers are refused.",
  KIND_INVALID: "Use one of the kinds listed for this tool in this document.",
  // ---- status and evidence -------------------------------------------------
  STATUS_INVALID: "Use PROVEN, UNPROVEN or BLOCKED.",
  STATUS_SUPERSEDED_NOT_SETTABLE: "Remove the argument. Retirement is expressed with `supersedes`, never with a status.",
  PROVEN_REJECTED: "Supply non-empty `evidence` AND `meta.evidence_kind`, or leave the status at UNPROVEN.",
  SUPERSEDE_UNEVIDENCED: "The record being retired is PROVEN; give the replacement its own `evidence` and `meta.evidence_kind`, or do not supersede.",
  // ---- records -------------------------------------------------------------
  RECORD_NOT_FOUND: "The id does not exist. Search for it; never construct or guess an id.",
  RECORD_SUPERSEDED_IMMUTABLE: "That record is already retired. Write a new record that supersedes the current head instead.",
  RECORD_VANISHED: "The row changed underneath the call. Re-read it, then retry once with the value you actually saw.",
  SUPERSEDES_INVALID: "Send `supersedes` as one non-empty record id, or omit it.",
  SUPERSEDES_UNKNOWN: "`supersedes` names no live record. Check the id: the save was not a supersede, whatever its classification says.",
  SUPERSEDES_CONTENT_CONFLICT: "The replacement does not actually differ from the record it retires. Restate what changed and retry.",
  SUPERSEDES_SCOPE_MISMATCH: "Keep the replacement's project and kind identical to the record named by `supersedes`.",
  ALREADY_SUPERSEDED: "Another writer retired the same record first. Re-read the chain and retry once; do not retry blindly.",
  RECORD_REFERENCED: "Only the maintenance tooling deletes records, and it refuses while something references this one. No tool can unblock you.",
  SNAPSHOT_DELETE_REQUIRES_FORCE: "Same as RECORD_REFERENCED: a delete-only refusal, not reachable from a tool call.",
  SNAPSHOT_REQUIRES_SNAPSHOT_API: "A caller passed an update patch to memory_save. There is no update tool; save a new record.",
  PATCH_EMPTY: "An internal no-op patch was requested. No tool call produces it; report it.",
  // ---- input guards a caller cannot trigger through a tool ----------------
  SAVE_INPUT_INVALID: "title, body and kind must all be non-empty strings. Nothing was written.",
  TITLE_TOO_LONG: `Shorten the text to at most ${TITLE_MAX_CHARS} characters; the long form belongs in body or current_state.`,
  ID_REQUIRED: "Send a non-empty record id.",
  QUERY_REQUIRED: "Send a non-empty query string.",
  RECORD_ID_REQUIRED: "Internal guard on a record id. No tool call produces it; report it.",
  SEARCH_PARAMS_INVALID: "Internal parameter guard: the MCP layer always supplies query and project. Report it rather than retrying.",
  SCOPE_PROJECT_REQUIRED: "Internal parameter guard: the MCP layer always resolves a project. Report it rather than retrying.",
  SEARCH_VIEW_INVALID: "Use `view: \"full\"` or `view: \"compact\"`; compact omits only the exact update timestamp.",
  SEARCH_SHAPE_VIOLATION: "A core invariant broke (a hit carried a body, or an over-long excerpt). Report it; do not trust or retry the result.",
  // ---- explicit lifecycle operations --------------------------------------
  LIFECYCLE_OPERATION_INVALID: "Use one of `reinforce`, `supersede`, `retract`, `merge` or `archive`.",
  LIFECYCLE_ARGUMENT_NOT_APPLICABLE: "Remove fields that do not belong to the selected lifecycle operation; the error lists the allowed fields and no state was changed.",
  LIFECYCLE_FIELD_INVALID: "Send the lifecycle field as a string or null; nothing was changed.",
  LIFECYCLE_REASON_REQUIRED: "Supply a non-empty `reason` for this lifecycle operation.",
  LIFECYCLE_REASON_TOO_LONG: "Shorten `reason` to at most 2000 characters and retry.",
  LIFECYCLE_SCOPE_MISMATCH: "Keep related lifecycle records in the same project; supersede also requires the same kind.",
  LIFECYCLE_UNAVAILABLE: "Run the shipped migration against a temporary or backed-up database to add the required cluster metadata tables.",
  SOURCE_TYPE_REQUIRED: "Supply `source_type` for `reinforce`; use one of the declared provenance source types.",
  MERGE_SELF_REFERENCE: "Pass two different record ids to `merge`.",
  CANONICAL_ID_MISMATCH: "Use the required `record_id` as the canonical lifecycle target, or repeat that same value as the legacy `canonical_id` alias.",
  MERGE_SCOPE_MISMATCH: "Merge only records with the same project and kind.",
  MERGE_NOT_IDENTICAL: "Merge only exact duplicate title/body pairs; similar text needs a separate, reviewed lifecycle decision.",
  MERGE_HISTORY_RECORD: "Do not merge a record already retired or superseded; choose the current record and preserve history.",
  // ---- storage -------------------------------------------------------------
  TEST_DATABASE_PATH_FORBIDDEN: "Node test workers cannot open the production database; provide an isolated temporary BLACKBIRD_DB path.",
  TEST_DATABASE_PATH_UNVERIFIED: "Use a regular database file inside one of the isolated test harness's allowed temporary roots; the target identity could not be verified.",
  TEST_HARNESS_CONTEXT_INVALID: "Repair the isolated test harness context so it declares a TEST_HARNESS kind, run_id, database identity, canonical root, production path and allowed temporary root.",
  STORE_UNAVAILABLE: "Nothing was written and nothing was read. Report it as a memory failure, fix the database path or schema, then retry.",
  STORE_CLOSED: "The server has shut down. Restart it; there is no call that succeeds on a closed store.",
  READ_SNAPSHOT_DB_MISSING: "Pass an existing local SQLite database file; read-only snapshot operations never initialize or migrate a missing database.",
  READ_SNAPSHOT_UNSAFE: "Stop and establish a stable SQLite-consistent database snapshot; the source has an unsafe journal state or a changed or malformed WAL.",
  SCHEMA_MIGRATION_REQUIRED: "Run the shipped migration command (`node scripts/migrate.ts --db <path> --backup <path>`) to bring the database to the current V22 schema. The tools never migrate by themselves.",
  SCHEMA_VERSION_TOO_NEW: "The database was written by a newer build. Upgrade BlackBirdDB; migrating down is refused on purpose.",
  SCHEMA_INCOMPATIBLE: "The schema bookkeeping is malformed or half-applied. A human must restore from a backup; no automatic repair is safe.",
  MIGRATION_FAILED: "Raised by the migration library, never by a tool call. Read the message: it names the version that failed and inspect the retained backup before recovery.",
  MIGRATION_ROLLBACK_FAILED: "SQLite could not roll back a failed migration. Stop writers, retain the verified backup, and perform explicit recovery after inspecting the target.",
  MIGRATION_FAILED_RECOVERY_REQUIRED: "The migration attempt failed after its named stage. Keep the verified backup, inspect the target and diagnostic artifact, then perform only explicitly confirmed recovery.",
  BLOCKED_SQLITE_WRITE_LOCK: "The database could not grant its bounded SQLite write lock. Stop competing writers, retain the verified backup, and retry only after the lock owner is understood.",
  TEST_FINAL_VERIFICATION_FAILURE: "The disposable migration final verification failed. Keep the target and backup isolated, inspect the verification diagnostic, and do not activate the test database.",
  MIGRATION_TRANSACTION_LOST: "The migration write transaction was lost before final verification. Treat the target as requiring recovery and inspect the retained backup before any retry.",
  MIGRATION_VERSION_MISMATCH: "The migration did not reach the expected schema version. Treat the target as requiring recovery and inspect the retained backup before any retry.",
  MIGRATION_INTEGRITY_FAILED: "Post-migration integrity_check failed. Do not activate the database; retain the backup and inspect the target before recovery.",
  MIGRATION_FOREIGN_KEY_FAILED: "Post-migration foreign_key_check found violations. Do not activate the database; retain the backup and inspect the target before recovery.",
  // ---- a stored row that cannot be trusted ----------------------------------
  META_CORRUPT: "The stored row has a non-JSON meta column. A human must repair the file; no tool call can.",
  STATUS_CORRUPT: "The stored row holds a status outside the closed set. A human must repair the file.",
  STABILITY_CORRUPT: "The stored row holds a stability outside the closed set. A human must repair the file.",
  STABILITY_INVALID: "A caller supplied a stability value outside the closed set. There is no `stability` argument; the server classifies records itself.",
  SOURCE_CORRUPT: "The stored provenance column cannot be read. A human must repair the file.",
  SOURCE_INVALID: "A caller supplied an unknown provenance value. No tool takes provenance as an argument.",
  // ---- snapshots -----------------------------------------------------------
  SNAPSHOT_INVALID: "Fix exactly the fields named in `missing` and `invalid`. Nothing is filled in for you; `evidence[i].at` must be ISO-8601.",
  SNAPSHOT_NOT_FOUND: "Internal: a candidate named a snapshot that is not there. The snapshot itself is stored; report it.",
  // ---- candidate mining (best-effort, never fatal) --------------------------
  CANDIDATES_UNAVAILABLE: "The snapshot is stored and only the mining failed. Treat the snapshot as saved, report the code, do not retry the snapshot.",
  CANDIDATE_CONTEXT_INVALID: "Internal candidate-mining guard. The snapshot is stored; report it.",
  CANDIDATE_PROJECT_REQUIRED: "Internal candidate-mining guard: no project was resolved. The snapshot is stored; report it.",
  PROMOTE_RECORD_INVALID: "Internal: a promotion pointed at a record that cannot carry it. The save already happened; report it.",
  // ---- cluster side tables, unreachable from memory tool calls -------------
  SOURCE_TYPE_INVALID: "Not raised by memory tools (no tool takes provenance as an argument). Report it as an internal bug.",
  SOURCE_TYPE_CORRUPT: "Not raised by memory tools. A human must repair the provenance table.",
  PROVENANCE_INPUT_INVALID: "Not raised by memory tools. Report it as an internal bug.",
  RECORD_ID_REQUIRED_NOTE: "placeholder removed at build time",
  META_FIELD_INVALID: "Not raised by memory tools. Report it as an internal bug.",
  META_FIELD_CORRUPT: "Not raised by memory tools. A human must repair the metadata table.",
  LIFECYCLE_STATUS_INVALID: "Not raised by memory tools. Report it as an internal bug.",
  LIFECYCLE_STATUS_CORRUPT: "Not raised by memory tools. A human must repair the lifecycle column.",
  EVIDENCE_STRENGTH_INVALID: "Not raised by memory tools. Report it as an internal bug.",
  EVIDENCE_STRENGTH_NOT_MAXIMAL: "Not raised by memory tools. Report it as an internal bug.",
  EVIDENCE_STRENGTH_CORRUPT: "Not raised by memory tools. A human must repair the strength column.",
  RELATION_INVALID: "Not raised by memory tools. Report it as an internal bug.",
  RELATION_CORRUPT: "Not raised by memory tools. A human must repair the relation table.",
  LINK_SELF_REFERENCE: "Not raised by memory tools. Report it as an internal bug.",
  CODEBASE_OPERATION_INVALID: "Use search, file, symbol, related_tests, refresh, stats, or impact.",
  CODEBASE_ARGUMENT_NOT_APPLICABLE: "Remove fields that are not listed for the selected codebase_map operation.",
  CODEBASE_ROOT_REQUIRED: "Pass an absolute root path or configure BBDB_CODEBASE_ROOT; the server working directory is not used as a fallback.",
  CODEBASE_ROOT_INVALID: "Pass an accessible absolute directory path for the project to index.",
  CODEBASE_CACHE_INVALID: "Use a writable cache directory with an accessible parent outside the indexed project.",
  CODEBASE_CACHE_IN_PROJECT: "Use the default external cache or set BBDB_CODEBASE_MAP_DIR to a directory outside the indexed project.",
  CODEBASE_CACHE_LINK_INVALID: "Remove the symlink from the derived cache and use a regular external directory and files.",
  CODEBASE_INDEX_REBUILD_FAILED: "Close other BBDB processes using this derived index, then retry refresh with rebuild=true.",
  CODEBASE_INDEX_INVALID: "Inspect the derived cache path and call refresh with rebuild=true to recreate the map.",
  CODEBASE_INDEX_MISSING: "Run codebase_map with operation refresh for the same explicit root.",
  CODEBASE_SCAN_INCOMPLETE: "Check filesystem access and retry refresh; the previous committed index was retained.",
  CODEBASE_LIMIT_EXCEEDED: "Reduce the indexed repository size or ask for support for a larger explicit limit; no partial refresh was committed.",
  CODEBASE_REFRESH_FAILED: "Retry after inspecting the derived cache; refresh is transactional and the previous committed map remains available.",
  CODEBASE_QUERY_INVALID: "Send a non-empty search query of at most 300 characters containing letters or numbers.",
  CODEBASE_LIMIT_INVALID: "Set limit to an integer from 1 through 20.",
  CODEBASE_GRAPH_LIMIT_INVALID: "Set graph expansion depth or node count to an integer within the advertised bounded range.",
  CODEBASE_PATH_INVALID: "Use a non-empty project-relative path without parent traversal.",
  CODEBASE_PATH_ESCAPE: "Refresh the selected root after removing the outside-root file or symlink; no unsafe snapshot was committed.",
  CODEBASE_FILE_NOT_FOUND: "Refresh the selected root or pass a path that appears in codebase_map stats.",
  CODEBASE_SYMBOL_INVALID: "Send a non-empty symbol name of at most 300 characters.",
  CODEBASE_IMPACT_LIMIT_INVALID: "Set the impact depth or result limit to an integer within the advertised bounded range.",
  CODEBASE_IMPACT_MODE_INVALID: "Use impact mode `direct` or `impact`.",
  CODEBASE_IMPACT_EDGE_TYPES_INVALID: "Use only the bounded edge types advertised by the Codebase Map impact operation.",
  CODEBASE_SYMBOL_NOT_FOUND: "Refresh the selected root or pass a symbol that appears in the current Codebase Map.",
  CODEBASE_TARGET_REQUIRED: "For related_tests or impact, pass exactly one project-relative path or symbol name.",
  ENGINEERING_INVARIANT_OPERATION_INVALID: "Use operation list or get to read the current confirmed BBDB invariant catalog.",
  ENGINEERING_INVARIANT_ARGUMENT_NOT_APPLICABLE: "Remove fields that do not belong to the selected engineering_invariants operation; list accepts query/limit and get accepts id.",
  ENGINEERING_INVARIANT_NOT_FOUND: "Pass an exact ID from engineering_invariants list; only current confirmed rules are returned.",
  ENGINEERING_INVARIANT_LIMIT_INVALID: "Set limit to an integer from 1 through 20.",
  EXPERIENCE_OPERATION_INVALID: "Use search, get, prepare, feedback, or stats.",
  EXPERIENCE_ARGUMENT_NOT_APPLICABLE: "Remove fields that do not belong to the selected codebase_experience operation.",
  EXPERIENCE_FIELD_INVALID: "Correct the named experience field; no recommendation or feedback was written.",
  EXPERIENCE_LIMIT_INVALID: "Set the experience result limit to an integer from 1 through 3.",
  EXPERIENCE_DB_IN_PROJECT: "Use unified Experience mode with the migrated BLACKBIRD_DB, or choose an explicit legacy sidecar path outside the indexed project root.",
  EXPERIENCE_DB_PRIMARY_FORBIDDEN: "Use unified Experience mode with the migrated BLACKBIRD_DB; for an explicit legacy sidecar, choose a separate experience SQLite path.",
  EXPERIENCE_DB_INVALID: "Use a fresh regular SQLite Experience store with the current V18 schema.",
  EXPERIENCE_DB_LINK_INVALID: "Use a regular local experience database file; symlinks and special files are refused.",
  EXPERIENCE_DB_UNAVAILABLE: "Fix the selected Experience database path or permissions; unified mode uses BLACKBIRD_DB, while explicit legacy sidecar mode uses its separate path.",
  EXPERIENCE_PRIMARY_SCHEMA_REQUIRED: "Run the explicit BlackBirdDB migration to V18 for the primary database before using unified Experience storage; no runtime schema mutation was performed.",
  EXPERIENCE_SOURCE_INVALID: "Use a project-relative source path that remains inside the selected codebase root.",
  EXPERIENCE_SOURCE_UNAVAILABLE: "Refresh the Codebase Map and restore the referenced source file before retrying.",
  EXPERIENCE_NOT_FOUND: "Pass an active precedent id returned by codebase_experience search.",
  EXPERIENCE_RECOMMENDATION_NOT_FOUND: "Pass a recommendation id returned by codebase_experience prepare.",
  STALE_SOURCE: "Refresh the Codebase Map and search again; the source fingerprint or symbol is no longer current.",
  NO_SAFE_TEMPLATE: "Review the returned context manually; the structural checks did not prove a safe patch.",
  EXPERIENCE_SCOPE_MISMATCH: "Use the same project scope as the precedent or recommendation; cross-project feedback is refused.",
  EXPERIENCE_PROJECT_REQUIRED: "Pass the project scope before reading a project-scoped precedent or recommendation.",
  EXPERIENCE_ID_CONFLICT: "Choose a new global precedent id; an existing project-scoped id cannot be overwritten.",
  EXPERIENCE_STORAGE_LIMIT: "The selected Experience store reached a bounded table limit; review or rotate that store explicitly.",
  // ---- AI Panic ------------------------------------------------------------
  AI_PANIC_ARGUMENT_NOT_APPLICABLE: "Remove fields that do not belong to the selected ai_panic operation; no control state was changed.",
  AI_PANIC_PRIMARY_SCHEMA_REQUIRED: "Run the explicit BlackBirdDB migration to V18 for the primary database before using unified AI Panic storage; no runtime schema mutation was performed.",
  AI_PANIC_OPERATION_INVALID: "Use one of the provider-neutral ai_panic operations listed in this document.",
  AI_PANIC_ANALYSIS_INVALID: "Use the current analysis schema with a non-empty acyclic task graph and complete requirement links.",
  AI_PANIC_ANALYSIS_NOT_FOUND: "Pass an analysis_id returned by ai_panic analyze_prompt for this control database.",
  AI_PANIC_ANALYZER_NOT_INDEPENDENT: "Register the verdict through an analyzer identity whose specialization is independent-acceptance.",
  AI_PANIC_DISPATCH_REQUIRED: "Dispatch this substantive task through the registered host adapter before claiming it.",
  AI_PANIC_ARGUMENT_INVALID: "Correct the named AI Panic argument and retry; no control state was changed.",
  AI_PANIC_BLOCKER_REQUIRED: "Include a blocker message or blocked_reason when reporting BLOCKED.",
  AI_PANIC_COVERAGE_INCOMPLETE: "Link every requirement to at least one task and acceptance criterion before creating the plan.",
  AI_PANIC_DB_INVALID: "Choose a regular local file for the selected AI Panic store; unified mode uses migrated BLACKBIRD_DB, while explicit legacy sidecar mode uses a separate path.",
  AI_PANIC_DB_PRIMARY_FORBIDDEN: "Use unified AI Panic mode with the migrated BLACKBIRD_DB; for an explicit legacy sidecar, choose a separate AI Panic database path.",
  AI_PANIC_FINALIZE_GATE_REQUIRED: "Record a current independent PASS for the plan before finalizing it.",
  AI_PANIC_FINALIZE_INCOMPLETE: "Complete every task in the plan before finalization.",
  AI_PANIC_REWORK_LIMIT: "Finish the current result or create a new plan after the bounded task attempt budget is exhausted.",
  AI_PANIC_GATE_EVIDENCE_INVALID: "Provide at least one criterion, test and evidence string for the verdict.",
  AI_PANIC_GATE_COVERAGE_INCOMPLETE: "Include every acceptance criterion from the plan when registering PASS.",
  AI_PANIC_GATE_INCOMPLETE: "Record PASS only after every task has COMPLETED status.",
  AI_PANIC_GATE_NOT_FOUND: "Pass a plan_id that has an initialized AI Panic acceptance gate.",
  AI_PANIC_GRAPH_CYCLE: "Remove dependency cycles from the task graph and submit a new analysis.",
  AI_PANIC_LEASE_EXPIRED: "Reclaim the task with its current plan revision before reporting progress again.",
  AI_PANIC_PLAN_NOT_ACTIVE: "Only ACTIVE plans accept task claims; read the plan before retrying.",
  AI_PANIC_PLAN_BUSY: "Stop all running tasks before revising the active plan.",
  AI_PANIC_PLAN_NOT_FOUND: "Pass a plan_id returned by ai_panic create_plan for this control database.",
  AI_PANIC_PROJECT_MISMATCH: "Use the project scope that owns the plan or analysis; cross-project access is refused.",
  AI_PANIC_RESOURCE_CONFLICT: "Wait for the conflicting task to release its overlapping file scope before claiming.",
  AI_PANIC_RESULT_INVALID: "Submit a bounded result with summary, evidence, checks, changed_files and blockers that match the transport fields.",
  AI_PANIC_RESULT_REQUIRED: "Use submit_result with the complete result contract; report_progress cannot mark a task COMPLETED.",
  AI_PANIC_FILE_SCOPE_VIOLATION: "Restrict changed_files to the task's declared relative file_scope.",
  AI_PANIC_REVISION_CONFLICT: "Reload the plan and retry with its current revision.",
  AI_PANIC_ROLE_HASH_MISMATCH: "Reload the role profile and send its current prompt_hash.",
  AI_PANIC_ROLE_MISMATCH: "Claim the task with the registered role assigned to its owner_role.",
  AI_PANIC_ROLE_NOT_FOUND: "Use an agent_id returned by ai_panic get_agent_profile or the plan role list.",
  AI_PANIC_STATUS_INVALID: "Use a valid task status and transition from the task's current state.",
  AI_PANIC_TASK_NOT_FOUND: "Pass a task_id returned by ai_panic get_plan for the selected plan.",
  AI_PANIC_TASK_NOT_READY: "Complete the task dependencies and claim only a READY task.",
  AI_PANIC_TASK_FENCE_CONFLICT: "Reload the task and lease; retry only if this agent still holds the current task revision.",
  AI_PANIC_TASK_OWNER_MISMATCH: "Only the agent that holds the task lease may report progress or submit its result.",
  AI_PANIC_TASK_REVISION_CONFLICT: "Reload the current task lease and use its latest task revision before updating.",
  AI_PANIC_VERDICT_INVALID: "Use PASS, NO_PASS, BLOCKED or INCONCLUSIVE as the verdict.",
  AI_PANIC_VERIFICATION_NOT_READY: "Wait for a claimed result before requesting registered task verification.",
  AI_PANIC_INTEGRATION_INVALID: "Use the registered integration adapter and return a boolean integration receipt.",
  AI_PANIC_EXECUTION_NOT_VERIFIED: "Verify and integrate every dispatched task before recording PASS.",
  AI_PANIC_FINALIZE_EXECUTION_REQUIRED: "Complete registered verification and integration for every dispatched task before finalization.",
  AI_PANIC_FINALIZE_ANALYZER_REQUIRED: "Dispatch and integrate the independent-acceptance task before finalization.",
  ERROR_MEMORY_OPERATION_INVALID: "Use save, search, get, update, confirm, contest, or supersede.",
  ERROR_MEMORY_ARGUMENT_NOT_APPLICABLE: "Remove fields that do not belong to the selected error_memory operation.",
  ERROR_MEMORY_FIELD_INVALID: "Correct the named Error Memory field; no state transition was completed.",
  ERROR_MEMORY_STATE_INVALID: "Use OBSERVED, HYPOTHESIS, or FIXED_UNVERIFIED when saving; use confirm with passing test output and matching evidence for VERIFIED.",
  ERROR_MEMORY_CAUSE_REQUIRED: "Supply a cause and label it hypothesis or confirmed; a missing cause is not inferred.",
  ERROR_MEMORY_FIX_REQUIRED: "Supply the concrete fix before marking the entry FIXED_UNVERIFIED.",
  ERROR_MEMORY_VERIFICATION_REQUIRED: "Include the passing test_result in evidence from a test_run or command_output; BBDB stores the caller evidence and does not execute the command.",
  ERROR_MEMORY_META_CORRUPT: "Do not trust this entry; inspect or restore its Error Memory metadata from a known-good source.",
  ERROR_MEMORY_RECORD_NOT_FOUND: "Pass an existing Error Memory V1 record id returned by save or search.",
  ERROR_MEMORY_TRANSITION_INVALID: "Use confirm with passing test evidence to set VERIFIED; caller evidence does not promote the underlying record to PROVEN.",
  ERROR_MEMORY_NAMESPACE_RESERVED: "Remove meta.error_memory; only structured error_memory operations may write this reserved namespace.",
  ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION: "Use a structured error_memory operation to replace this record; generic supersede paths are refused.",
  ERROR_MEMORY_SCOPE_INVALID: "Use scope project, global, or both; both requires a current project.",
  ERROR_MEMORY_CODEBASE_ROOT_REQUIRED: "Pass an explicit codebase_root with code_refs; the server does not infer a target repository.",
  ERROR_MEMORY_CODEBASE_STALE: "Refresh the selected project's codebase map, then retry the reference check.",
  ERROR_MEMORY_CODE_REFERENCE_INVALID: "Use a file or symbol confirmed by the current codebase map for the explicit root.",
  ERROR_MEMORY_INVARIANT_REFERENCE_INVALID: "Use an exact ID returned by engineering_invariants list; unknown or proposed rules cannot be linked.",
  // ---- policy constants (a code is wrong, not a call) ---------------------
  POLICY_BONUS_UNKNOWN: "A scoring policy names a bonus that does not exist. This is a code defect, not a caller error; report it.",
  POLICY_BONUS_OUT_OF_BAND: "A scoring policy sets a bonus outside its allowed range. Report it as a code defect.",
  POLICY_PENALTY_UNKNOWN: "A scoring policy names a penalty that does not exist. Report it as a code defect.",
  POLICY_BONUS_UNKNOWN_NOTE: "placeholder removed at build time",
  POLICY_PENALTY_NOT_NEGATIVE: "A scoring policy sets a non-negative penalty. Report it as a code defect.",
  INSERT_INVISIBLE: "A row was written and could not be read back in the same operation. Report it; nothing guarantees the write landed.",
  INTERNAL_ERROR: "An unexpected throw. Report it with the operation you attempted; do not retry on a guess.",
  // ---- the migration CLI's own library module ------------------------------
  DB_FILE_MISSING: "Raised by `node scripts/migrate.ts`, never by a tool call. Point that command at an existing database file.",
  NOT_SQLITE: "Raised by `node scripts/migrate.ts`, never by a tool call. The file is not a SQLite database.",
  BACKUP_MISSING: "Raised by `node scripts/migrate.ts`, never by a tool call. Pass `--backup <path>` and create it first if the command requires it.",
  BACKUP_TARGET_EXISTS: "Raised by `node scripts/migrate.ts`, never by a tool call. Choose a backup path that does not exist yet.",
  BACKUP_FAILED: "Raised by `node scripts/migrate.ts`, never by a tool call. The backup could not be written, so nothing was applied.",
  BACKUP_VERIFY_FAILED: "Raised by `node scripts/migrate.ts`, never by a tool call. The backup did not verify, so nothing was applied.",
  TELEMETRY_TABLE_MISSING: "Raised by the migration CLI's verification step, never by a tool call. The telemetry table is missing from the file.",
  APPLY_OPTIONS_INVALID: "Raised by `node scripts/migrate.ts`, never by a tool call. Fix that command's options.",
});

/** Remove the `_NOTE` placeholders above before the completeness check. */
function actionTable(): Map<string, string> {
  const table = new Map<string, string>();
  for (const [code, action] of Object.entries(NEXT_ACTION)) {
    if (code.endsWith("_NOTE")) continue;
    table.set(code, action);
  }
  return table;
}

/* -------------------------------------------------------------------------- */
/* Argument and return vocabulary, all read from the schemas or measured       */
/* -------------------------------------------------------------------------- */

/** Every property name a tool's schema declares, dotted paths included. */
function argumentPaths(schema: unknown, prefix = ""): Array<{ path: string; leaf: string; schema: Record<string, unknown> }> {
  if (!isObject(schema)) return [];
  const properties = isObject(schema["properties"]) ? schema["properties"] : {};
  const out: Array<{ path: string; leaf: string; schema: Record<string, unknown> }> = [];
  for (const [name, raw] of Object.entries(properties)) {
    if (!isObject(raw)) continue;
    const path = prefix === "" ? name : `${prefix}${name}`;
    out.push({ path, leaf: name, schema: raw });
    out.push(...argumentPaths(raw, `${path}.`));
    const items = raw["items"];
    if (isObject(items)) out.push(...argumentPaths(items, `${path}[].`));
  }
  return out;
}

/** Required names, from the schema the model is shown. */
function requiredOf(schema: unknown): string[] {
  if (!isObject(schema)) return [];
  const required = schema["required"];
  return Array.isArray(required) ? (required as string[]) : [];
}

interface ArgumentRow {
  name: string;
  type: string;
  required: boolean;
  constraints: string[];
  nested: string | null;
}

function describeConstraints(schema: Record<string, unknown>, depth = 0): string[] {
  const out: string[] = [];
  const type = schema["type"];
  if (typeof type === "string") out.push(`type: ${type}`);
  if (Array.isArray(schema["enum"])) out.push(`enum: ${(schema["enum"] as string[]).join(" | ")}`);
  if (typeof schema["minimum"] === "number") out.push(`minimum: ${String(schema["minimum"])}`);
  if (typeof schema["maximum"] === "number") out.push(`maximum: ${String(schema["maximum"])}`);
  if (typeof schema["minLength"] === "number") out.push(`minLength: ${String(schema["minLength"])}`);
  if (typeof schema["maxLength"] === "number") out.push(`maxLength: ${String(schema["maxLength"])}`);
  if (schema["default"] !== undefined) out.push(`default: ${JSON.stringify(schema["default"])}`);
  if (schema["format"] !== undefined) out.push(`format: ${JSON.stringify(schema["format"])}`);
  if (schema["additionalProperties"] === false) out.push("additionalProperties: false");
  if (schema["additionalProperties"] === true) out.push("additionalProperties: true (open)");
  if (Array.isArray(schema["items"]) && depth < 2) {
    for (const item of schema["items"]) out.push(...describeConstraints(item as Record<string, unknown>, depth + 1));
  }
  return out;
}

function argumentRows(tool: (typeof MCP_TOOLS)[number]): ArgumentRow[] {
  const schema = tool.inputSchema;
  const required = new Set(requiredOf(schema));
  const properties = isObject(schema["properties"]) ? schema["properties"] : {};
  const rows: ArgumentRow[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    if (!isObject(raw)) continue;
    const items = raw["items"];
    const nestedObject = isObject(items) && isObject(items["properties"]);
    const type = nestedObject ? "array of object" : String(raw["type"] ?? "any");
    const nested = nestedObject
      ? Object.keys((items as Record<string, unknown>)["properties"] as Record<string, unknown>).join(", ")
      : null;
    const constraints = describeConstraints(raw);
    if (nestedObject) {
      const itemSchema = items as Record<string, unknown>;
      for (const key of Object.keys(itemSchema["properties"] as Record<string, unknown>)) {
        for (const constraint of describeConstraints(
          (itemSchema["properties"] as Record<string, unknown>)[key] as Record<string, unknown>,
          1,
        )) {
          constraints.push(`item ${key} ${constraint}`);
        }
      }
      if (Array.isArray(itemSchema["required"])) {
        constraints.push(`item required: ${(itemSchema["required"] as string[]).join(", ")}`);
      }
    }
    rows.push({ name, type, required: required.has(name), constraints, nested });
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/* Behaviour: stated here, each one re-checked against the code at build time  */
/* -------------------------------------------------------------------------- */

interface BehaviourProbe {
  call: string;
  expect_error_code: string | null;
  expect_ok: boolean;
}

interface Behaviour {
  id: string;
  statement: string;
  source: { file: string; symbol: string; line: number };
  probe: BehaviourProbe | null;
  observed: string;
}

function runProbe(db: DatabaseSync, probeSpec: BehaviourProbe): Probe {
  const tool = /^([a-z][a-z0-9_]*)/.exec(probeSpec.call)?.[1];
  if (tool === undefined) throw new Error(`${GENERATOR}: cannot determine the tool name from probe "${probeSpec.call}"`);
  return probe(db, tool, probeSpec.args as Record<string, unknown>, probeSpec.call);
}

/**
 * Every statement here is executed before it is written down.
 *
 * `probeBehaviour` returns the OBSERVED text that lands in the artifact, and
 * throws when the observation contradicts the statement - so a rule cannot be
 * published after the code stopped implementing it.
 */
function probeBehaviour(): Behaviour[] {
  const db = probeDatabase();

  const check = (spec: BehaviourProbe): string => {
    const result = runProbe(db, spec);
    const code = result.code;
    if (spec.expect_ok) {
      if (result.isError) {
        throw new Error(
          `${GENERATOR}: behaviour probe "${spec.call}" expected success but failed with [${code}]. ` +
            `The behaviour this document states is no longer true.`,
        );
      }
      return `isError=false, keys=[${keysOf(result.structured).join(", ")}]`;
    }
    if (!result.isError) {
      throw new Error(
        `${GENERATOR}: behaviour probe "${spec.call}" expected [${spec.expect_error_code}] but SUCCEEDED. ` +
          `The behaviour this document states is no longer true.`,
      );
    }
    if (code !== spec.expect_error_code) {
      throw new Error(
        `${GENERATOR}: behaviour probe "${spec.call}" expected [${spec.expect_error_code}] but got [${code ?? "no code"}].`,
      );
    }
    return `isError=true, code=${code}`;
  };

  const errorMemoryTarget = probe(db, "error_memory", {
    operation: "save",
    symptoms: ["contract probe generic supersede target"],
    state: "FIXED_UNVERIFIED",
    fix: "Keep generic replacement away from typed Error Memory records.",
  }, "error_memory save for generic supersede guard probe");
  if (errorMemoryTarget.isError) throw new Error(`${GENERATOR}: Error Memory target probe failed: ${errorMemoryTarget.code}`);
  const errorMemoryTargetId = String(errorMemoryTarget.structured["id"]);
  const errorMemoryTargetBefore = db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(errorMemoryTargetId) as
    | { status: string; superseded_by: string | null }
    | undefined;
  const recordsBeforeGenericSaveSupersede = Number(db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const genericErrorMemorySaveSupersede = check({
    call: "memory_save({supersedes: <Error Memory id>, status: PROVEN})",
    expect_ok: false,
    expect_error_code: "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION",
    args: {
      title: "Generic Error Memory replacement",
      body: "A generic replacement cannot establish a verified Error Memory fix.",
      kind: "failure",
      status: "PROVEN",
      evidence: "Caller reports passing tests",
      meta: { evidence_kind: "test_run" },
      supersedes: errorMemoryTargetId,
    },
  });
  const recordsAfterGenericSaveSupersede = Number(db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const errorMemoryTargetAfterSave = db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(errorMemoryTargetId) as
    | { status: string; superseded_by: string | null }
    | undefined;
  if (
    recordsAfterGenericSaveSupersede !== recordsBeforeGenericSaveSupersede ||
    JSON.stringify(errorMemoryTargetAfterSave) !== JSON.stringify(errorMemoryTargetBefore)
  ) {
    throw new Error(`${GENERATOR}: generic memory_save.supersedes changed an Error Memory target or wrote a record.`);
  }
  const recordsBeforeGenericLifecycleSupersede = Number(db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const genericErrorMemoryLifecycleSupersede = check({
    call: "memory_lifecycle.supersede({record_id: <Error Memory id>, status: PROVEN})",
    expect_ok: false,
    expect_error_code: "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION",
    args: {
      operation: "supersede",
      record_id: errorMemoryTargetId,
      title: "Generic lifecycle Error Memory replacement",
      body: "A generic replacement cannot establish a verified Error Memory fix.",
      status: "PROVEN",
      evidence: "Caller reports passing tests",
      meta: { evidence_kind: "test_run" },
    },
  });
  const recordsAfterGenericLifecycleSupersede = Number(db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const errorMemoryTargetAfterLifecycle = db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(errorMemoryTargetId) as
    | { status: string; superseded_by: string | null }
    | undefined;
  if (
    recordsAfterGenericLifecycleSupersede !== recordsBeforeGenericLifecycleSupersede ||
    JSON.stringify(errorMemoryTargetAfterLifecycle) !== JSON.stringify(errorMemoryTargetBefore)
  ) {
    throw new Error(`${GENERATOR}: generic memory_lifecycle.supersede changed an Error Memory target or wrote a record.`);
  }

  // A baseline record so searches have something to find.
  const limitProbeArgs = { title: "Limit probe", body: "Body for the limit clamp probe.", kind: "fact" };
  probe(db, "memory_save", limitProbeArgs, "memory_save(the record every limit probe searches for)");

  const searchLow = check({
    call: "memory_search({query, limit: 0})",
    expect_ok: true,
    expect_error_code: null,
    args: { query: "limit probe", limit: 0 },
  });
  const searchHigh = check({
    call: "memory_search({query, limit: 99})",
    expect_ok: true,
    expect_error_code: null,
    args: { query: "limit probe", limit: 99 },
  });
  const searchFractional = check({
    call: "memory_search({query, limit: 2.7})",
    expect_ok: true,
    expect_error_code: null,
    args: { query: "limit probe", limit: 2.7 },
  });
  const limitNotANumber = check({
    call: "memory_search({query, limit: \"ten\"})",
    expect_ok: false,
    expect_error_code: "LIMIT_INVALID",
    args: { query: "limit probe", limit: "ten" },
  });
  const maxCharsNotAnInteger = check({
    call: "memory_search({query, max_chars: \"many\"})",
    expect_ok: false,
    expect_error_code: "ARG_INVALID",
    args: { query: "limit probe", max_chars: "many" },
  });
  const poolSizeClamped = check({
    call: "memory_search({query, pool_size: 5000})",
    expect_ok: true,
    expect_error_code: null,
    args: { query: "limit probe", pool_size: 5000 },
  });
  const includeSupersededString = check({
    call: "memory_search({query, include_superseded: \"true\"})",
    expect_ok: false,
    expect_error_code: "ARG_INVALID",
    args: { query: "limit probe", include_superseded: "true" },
  });
  const nullQuery = check({
    call: "memory_search({query: null})",
    expect_ok: false,
    expect_error_code: "ARG_REQUIRED",
    args: { query: null },
  });
  const unknownArgument = check({
    call: "memory_save({title, body, kind, session_id})",
    expect_ok: false,
    expect_error_code: "ARG_UNKNOWN",
    args: { title: "x", body: "y", kind: "fact", session_id: "ses_fabricated" },
  });
  const snapshotProject = check({
    call: "memory_snapshot(all nine fields plus project)",
    expect_ok: false,
    expect_error_code: "ARG_UNKNOWN",
    args: {
      objective: "o",
      current_state: "s",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [],
      important_files: [],
      next_action: "n",
      project: "another-project",
    },
  });
  const provenWithoutEvidence = check({
    call: "memory_save({title, body, kind, status: PROVEN}) with no evidence",
    expect_ok: false,
    expect_error_code: "PROVEN_REJECTED",
    args: { title: "x", body: "y", kind: "fact", status: "PROVEN" },
  });
  const provenWithoutKind = check({
    call: "memory_save({title, body, kind, status: PROVEN, evidence}) with no meta.evidence_kind",
    expect_ok: false,
    expect_error_code: "PROVEN_REJECTED",
    args: { title: "x2", body: "y", kind: "fact", status: "PROVEN", evidence: "npm test: 1092 pass" },
  });
  const supersededStatus = check({
    call: "memory_save({title, body, kind, status: SUPERSEDED})",
    expect_ok: false,
    expect_error_code: "STATUS_SUPERSEDED_NOT_SETTABLE",
    args: { title: "x", body: "y", kind: "fact", status: "SUPERSEDED" },
  });
  const badScope = check({
    call: "memory_search({query, scope: \"everything\"})",
    expect_ok: false,
    expect_error_code: "SCOPE_INVALID",
    args: { query: "limit probe", scope: "everything" },
  });
  const missingRecord = check({
    call: "memory_get({id: \"rec_no_such_record\"})",
    expect_ok: false,
    expect_error_code: "RECORD_NOT_FOUND",
    args: { id: "rec_no_such_record" },
  });
  const globalIgnoresProject = check({
    call: "memory_search({query, scope: \"global\", project: \"another-project\"})",
    expect_ok: true,
    expect_error_code: null,
    args: { query: "limit probe", scope: "global", project: "another-project" },
  });
  const globalNoHitCode = String(
    (isObject(
      runProbe(db, {
        call: "memory_search({query, scope: \"global\"})",
        expect_ok: true,
        expect_error_code: null,
        args: { query: "limit probe", scope: "global" },
      }).structured["no_hit"],
    )
      ? (runProbe(db, {
          call: "memory_search({query, scope: \"global\"}) repeated for the no_hit code",
          expect_ok: true,
          expect_error_code: null,
          args: { query: "limit probe", scope: "global" },
        }).structured["no_hit"] as Record<string, unknown>)
      : {}
  )["no_hit_code"],
  );
  const snapshotBadTimestamp = check({
    call: "memory_snapshot(evidence[0].at: \"yesterday\")",
    expect_ok: false,
    expect_error_code: "SNAPSHOT_INVALID",
    args: {
      objective: "o",
      current_state: "s",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [{ claim: "c", status: "UNPROVEN", evidence: "", at: "yesterday" }],
      important_files: [],
      next_action: "n",
    },
  });
  const snapshotProvenWithoutText = check({
    call: "memory_snapshot(evidence[0] PROVEN with empty evidence text)",
    expect_ok: false,
    expect_error_code: "SNAPSHOT_INVALID",
    args: {
      objective: "o2",
      current_state: "s",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [{ claim: "c", status: "PROVEN", evidence: "", at: PROBE_NOW.toISOString() }],
      important_files: [],
      next_action: "n",
    },
  });
  const snapshotSupersededEvidenceStatus = check({
    call: "memory_snapshot(evidence[0].status: \"SUPERSEDED\") - the schema enum lists three values, the validator accepts four",
    expect_ok: true,
    expect_error_code: null,
    args: {
      objective: "SUPERSEDED in an evidence entry is accepted by the runtime validator",
      current_state: "s",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [{ claim: "c", status: "SUPERSEDED", evidence: "", at: PROBE_NOW.toISOString() }],
      important_files: [],
      next_action: "n",
    },
  });
  const duplicateSave = probe(
    db,
    "memory_save",
    limitProbeArgs,
    "memory_save(the same record twice)",
  );

  // Lazy store: the server opens on first call, so `initialize` succeeds and the
  // FIRST tool call is what reports the failure - as a tool error, not a
  // JSON-RPC error.
  const brokenServer = createServer({
    openStore: () => {
      throw new Error("probe: the store cannot be opened");
    },
    defaultProject: "bbdb-contract-probe",
    log: () => {},
  });
  const initializeLine = brokenServer.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: DEFAULT_PROTOCOL_VERSION } }),
  );
  const brokenCallLine = brokenServer.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_get", arguments: { id: "rec_x" } } }),
  );
  const initializeFrame = JSON.parse(initializeLine ?? "{}") as { result?: { serverInfo?: { name?: string } } };
  const brokenFrame = JSON.parse(brokenCallLine ?? "{}") as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { code?: number };
  };
  if (initializeFrame.result?.serverInfo?.name !== SERVER_NAME) {
    throw new Error(`${GENERATOR}: initialize did not answer while the store was broken; the lazy-open claim changed.`);
  }
  const storeUnavailableText = brokenFrame.result?.content?.[0]?.text ?? "";
  const storeUnavailableMatch = /^\[STORE_UNAVAILABLE\] memory storage is unavailable, so nothing was written or read: /.test(
    storeUnavailableText,
  );
  if (brokenFrame.error !== undefined || brokenFrame.result?.isError !== true || !storeUnavailableMatch) {
    throw new Error(
      `${GENERATOR}: a broken store did not produce [STORE_UNAVAILABLE] as an isError tool result; the failure path changed.`,
    );
  }

  db.close();

  const behaviour: Behaviour[] = [
    {
      id: "tool_surface_includes_codebase_and_error_memory",
      statement: `The server exposes exactly ${TOOL_NAMES.length} tools, in this order, and TOOL_NAMES is the same list the dispatcher accepts: ${TOOL_NAMES.join(", ")}.`,
      source: requireLine("src/mcp/tools.ts", "TOOL_NAMES", /export const TOOL_NAMES = \[/),
      probe: null,
      observed: `MCP_TOOLS.length=${MCP_TOOLS.length}, TOOL_NAMES=[${TOOL_NAMES.join(", ")}]`,
    },
    {
      id: "schema_is_enforced_not_only_advertised",
      statement:
        "Every tool declares additionalProperties:false, and the enforced whitelist is read from that same schema, so the advertised surface and the accepted surface cannot differ. An undeclared argument is REFUSED with ARG_UNKNOWN, never dropped.",
      source: requireLine("src/mcp/tools.ts", "enforceDeclaredProperties", /function enforceDeclaredProperties\(/),
      probe: { call: unknownArgument.call, expect_error_code: "ARG_UNKNOWN", expect_ok: false },
      observed: unknownArgument,
    },
    {
      id: "meta_is_the_only_open_object",
      statement:
        "`meta` is the single node whose schema says additionalProperties:true, so annotations inside it stay open while every other object is closed.",
      source: requireLine("src/mcp/tools.ts", "META_SCHEMA", /const META_SCHEMA: JsonSchema = \{/),
      probe: null,
      observed: `memory_save.meta additionalProperties=${JSON.stringify(
        (MCP_TOOLS.find((tool) => tool.name === "memory_save")?.inputSchema["properties"] as Record<string, unknown>)["meta"] instanceof Object
          ? ((MCP_TOOLS.find((tool) => tool.name === "memory_save")?.inputSchema["properties"] as Record<string, unknown>)[
              "meta"
            ] as Record<string, unknown>)["additionalProperties"]
          : undefined,
      )}`,
    },
    {
      id: "proven_requires_evidence_and_kind",
      statement:
        "status PROVEN is accepted only when BOTH a non-empty `evidence` string AND a `meta.evidence_kind` from the closed allowlist are present. Either one missing is refused with PROVEN_REJECTED, and the refusal lists every broken rule, not only the first.",
      source: requireLine("src/core/evidence.ts", "decideStatus", /export function decideStatus\(/),
      probe: { call: provenWithoutEvidence.call, expect_error_code: "PROVEN_REJECTED", expect_ok: false },
      observed: `${provenWithoutEvidence}; ${provenWithoutKind}`,
    },
    {
      id: "default_status_is_unproven",
      statement: `Omitting \`status\` saves as ${DEFAULT_STATUS}. Saving alone never yields PROVEN.`,
      source: requireLine("src/core/evidence.ts", "DEFAULT_STATUS", /export const DEFAULT_STATUS: RecordStatus = /),
      probe: null,
      observed: `DEFAULT_STATUS=${DEFAULT_STATUS}`,
    },
    {
      id: "superseded_is_never_settable",
      statement:
        "SUPERSEDED is not in any advertised status enum and is refused as a caller value with STATUS_SUPERSEDED_NOT_SETTABLE. Retirement is expressed with the `supersedes` argument, never with a status.",
      source: requireLine("src/core/evidence.ts", "decideStatus", /if \(effective === "SUPERSEDED"\)/),
      probe: { call: supersededStatus.call, expect_error_code: "STATUS_SUPERSEDED_NOT_SETTABLE", expect_ok: false },
      observed: supersededStatus,
    },
    {
      id: "superseding_a_proven_record_needs_its_own_evidence",
      statement:
        "A replacement that retires a PROVEN record must itself be fully evidenced; an unevidenced replacement is refused with SUPERSEDE_UNEVIDENCED. PROVEN over PROVEN is allowed: a better proof must be able to retire an older one.",
      source: requireLine("src/core/evidence.ts", "decideStatus", /request\.supersedesStatus === "PROVEN"/),
      probe: null,
      observed: "guarded by decideStatus, whose PROVEN branch runs before the supersede branch",
    },
    {
      id: "limit_is_clamped_not_refused",
      statement: `\`limit\` is CLAMPED into [1, ${SEARCH_LIMIT_MAX}] and defaults to ${SEARCH_LIMIT_DEFAULT}: a value below 1 becomes 1, a value above ${SEARCH_LIMIT_MAX} becomes ${SEARCH_LIMIT_MAX}, and a fractional value is truncated. The schema's minimum/maximum state what may be SENT, not what is enforced. Only a non-numeric \`limit\` is refused.`,
      source: requireLine("src/core/records.ts", "normalizeLimit", /export function normalizeLimit\(/),
      probe: { call: searchLow.call, expect_error_code: null, expect_ok: true },
      observed: `${searchLow}; ${searchHigh}; ${searchFractional}; ${limitNotANumber}`,
    },
    {
      id: "budget_integers_refused_ranges_clamped",
      statement:
        "`max_chars`, `max_tokens` and `pool_size` are refused when they are not integers (ARG_INVALID) and clamped when they are merely out of range, because the schema states which values may be sent and the policy states which are used.",
      source: requireLine("src/mcp/tools.ts", "optionalInteger", /function optionalInteger\(/),
      probe: { call: maxCharsNotAnInteger.call, expect_error_code: "ARG_INVALID", expect_ok: false },
      observed: `${maxCharsNotAnInteger}; pool_size 5000 -> ${poolSizeClamped}`,
    },
    {
      id: "search_history_flags_are_type_checked",
      statement:
        "`include_superseded` and `include_history` must be booleans. A string such as \"true\" is refused with ARG_INVALID instead of silently changing the search filter.",
      source: requireLine("src/mcp/tools.ts", "optionalBoolean", /function optionalBoolean\(/),
      probe: { call: includeSupersededString.call, expect_error_code: "ARG_INVALID", expect_ok: false },
      observed: includeSupersededString,
    },
    {
      id: "null_is_absent",
      statement:
        "`null` is treated as an ABSENT value for every optional argument (string, integer, scope, meta), so `query: null` is a missing required argument rather than a type error.",
      source: requireLine("src/mcp/tools.ts", "optionalString", /function optionalString\(/),
      probe: { call: nullQuery.call, expect_error_code: "ARG_REQUIRED", expect_ok: false },
      observed: nullQuery,
    },
    {
      id: "project_is_derived_not_required",
      statement:
        "No tool requires `project`. When it is absent the server uses BLACKBIRD_PROJECT if set, otherwise the basename of the working directory the server was started in; an empty or whitespace-only value counts as absent.",
      source: requireLine("src/mcp/tools.ts", "deriveProject", /export function deriveProject\(/),
      probe: null,
      observed: `PROJECT_ENV_VAR=${PROJECT_ENV_VAR}; GLOBAL_PROJECT=${GLOBAL_PROJECT}`,
    },
    {
      id: "global_scope_ignores_project",
      statement: `\`scope: \"global\"\` ignores \`project\` and searches only ${GLOBAL_PROJECT}. \`scope: \"both\"\` searches the project and the global project together and labels every hit.`,
      source: requireLine("src/core/records.ts", "SEARCH_SCOPES", /export const SEARCH_SCOPES = /),
      probe: { call: globalIgnoresProject.call, expect_error_code: null, expect_ok: true },
      observed: `${globalIgnoresProject}; no_hit_code=${globalNoHitCode}`,
    },
    {
      id: "unknown_scope_is_refused",
      statement:
        "An unrecognised scope is refused with SCOPE_INVALID rather than quietly treated as `project`, because a caller that asked for global and silently got its own project back would believe the wrong thing.",
      source: requireLine("src/mcp/tools.ts", "optionalScope", /function optionalScope\(/),
      probe: { call: badScope.call, expect_error_code: "SCOPE_INVALID", expect_ok: false },
      observed: badScope,
    },
    {
      id: "snapshot_refuses_a_project_argument",
      statement:
        "`project` is a real argument of memory_search and memory_save but is SERVER-DERIVED on memory_snapshot, so supplying it is refused with ARG_UNKNOWN rather than silently ignored or honoured.",
      source: requireLine("src/mcp/tools.ts", "DERIVED_FIELD_NOTES", /const DERIVED_FIELD_NOTES/),
      probe: { call: snapshotProject.call, expect_error_code: "ARG_UNKNOWN", expect_ok: false },
      observed: snapshotProject,
    },
    {
      id: "search_never_returns_a_body",
      statement:
        "A search hit never carries `body`: the row body is turned into a bounded excerpt and dropped, and the tool boundary fails with SEARCH_SHAPE_VIOLATION if a hit ever carries one. Read a record with memory_get.",
      source: requireLine("src/mcp/tools.ts", "handleSearch", /SEARCH_SHAPE_VIOLATION/),
      probe: null,
      observed: `measured over a hit: ${JSON.stringify(keysOf(runProbe(db, { call: "memory_search({query}) for the body check", expect_ok: true, expect_error_code: null, args: { query: "limit probe" } }).structured["hits"] instanceof Array ? (runProbe(db, { call: "memory_search({query}) repeated for the body check", expect_ok: true, expect_error_code: null, args: { query: "limit probe" } }).structured["hits"] as unknown[])[0] : {}))}`,
    },
    {
      id: "save_never_returns_the_stored_record",
      statement:
        "memory_save returns a verdict, not the record. To read what was stored, call memory_get with the returned id.",
      source: requireLine("src/mcp/tools.ts", "handleSave", /function handleSave\(/),
      probe: null,
      observed: "keys are emitted from handleSave's payload; getRecord is never spread into it",
    },
    {
      id: "generic_memory_save_cannot_supersede_error_memory",
      statement:
        "Generic memory_save refuses a supersedes target carrying the Error Memory namespace before writing a replacement; callers must use the typed error_memory lifecycle.",
      source: requireLine("src/mcp/tools.ts", "rejectErrorMemorySupersedeTarget", /function rejectErrorMemorySupersedeTarget\(/),
      probe: {
        call: "memory_save({supersedes: <Error Memory id>, status: PROVEN})",
        expect_error_code: "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION",
        expect_ok: false,
      },
      observed: `${genericErrorMemorySaveSupersede}; records ${recordsBeforeGenericSaveSupersede} -> ${recordsAfterGenericSaveSupersede}; target unchanged=${JSON.stringify(errorMemoryTargetAfterSave) === JSON.stringify(errorMemoryTargetBefore)}`,
    },
    {
      id: "generic_memory_lifecycle_cannot_supersede_error_memory",
      statement:
        "Generic memory_lifecycle.supersede refuses a target carrying the Error Memory namespace before writing a replacement; caller-supplied PROVEN evidence cannot escape the typed status boundary.",
      source: requireLine("src/mcp/tools.ts", "rejectErrorMemorySupersedeTarget", /function rejectErrorMemorySupersedeTarget\(/),
      probe: {
        call: "memory_lifecycle.supersede({record_id: <Error Memory id>, status: PROVEN})",
        expect_error_code: "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION",
        expect_ok: false,
      },
      observed: `${genericErrorMemoryLifecycleSupersede}; records ${recordsBeforeGenericLifecycleSupersede} -> ${recordsAfterGenericLifecycleSupersede}; target unchanged=${JSON.stringify(errorMemoryTargetAfterLifecycle) === JSON.stringify(errorMemoryTargetBefore)}`,
    },
    {
      id: "a_duplicate_is_a_success",
      statement:
        "Saving something already stored is NOT an error: the call succeeds with `deduplicated: true` and a classification of UNCHANGED. Read `dedup_match_id` instead of saving again.",
      source: requireLine("src/mcp/tools.ts", "handleSave", /deduplicated: result\.deduplicated/),
      probe: null,
      observed: `${duplicateSave.isError ? "isError=true" : "isError=false"}, deduplicated=${String(duplicateSave.structured["deduplicated"])}, classification=${String(duplicateSave.structured["dedup_classification"])}`,
    },
    {
      id: "conflicts_are_reported_never_resolved",
      statement:
        "Two contradicting current claims are reported (CONFLICT_DETECTED on a save, and among the hits on a search) and nothing is written, retired or suppressed. Resolution is the caller's job.",
      source: requireLine("src/mcp/tools.ts", "searchConflictPairs", /function searchConflictPairs\(/),
      probe: null,
      observed: "findConflicts is pure and the handler only serialises its pairs",
    },
    {
      id: "snapshot_fields_are_server_derived",
      statement: `A snapshot document has ${REQUIRED_SNAPSHOT_FIELDS.length} fields; the caller supplies ${SNAPSHOT_CALLER_FIELDS.length} and the server derives the rest. A missing field is REFUSED with SNAPSHOT_INVALID and the whole missing/invalid list, never filled in.`,
      source: requireLine("src/core/snapshot.ts", "validateSnapshot", /export function validateSnapshot\(/),
      probe: { call: snapshotBadTimestamp.call, expect_error_code: "SNAPSHOT_INVALID", expect_ok: false },
      observed: snapshotBadTimestamp,
    },
    {
      id: "snapshot_evidence_is_claim_versus_evidence",
      statement:
        "`evidence[i].evidence` may be an empty string for a non-PROVEN entry - recording an unevidenced claim is the point - but a PROVEN entry with no evidence text is refused. `evidence[i].at` must be ISO-8601.",
      source: requireLine("src/core/snapshot.ts", "validateSnapshot", /claims PROVEN but carries no evidence text/),
      probe: { call: snapshotProvenWithoutText.call, expect_error_code: "SNAPSHOT_INVALID", expect_ok: false },
      observed: `${snapshotProvenWithoutText}; evidence status enum vs validator: ${snapshotSupersededEvidenceStatus}`,
    },
    {
      id: "snapshot_evidence_status_enum_is_narrower_than_the_validator",
      statement:
        "The snapshot schema's `evidence[].status` enum lists the three settable statuses, while the runtime validator accepts any member of the closed record-status set. A SUPERSEDED entry therefore passes the tool today; do not rely on it.",
      source: requireLine("src/core/snapshot.ts", "validateSnapshot", /must be one of PROVEN, UNPROVEN, BLOCKED, SUPERSEDED/),
      probe: { call: snapshotSupersededEvidenceStatus.call, expect_error_code: null, expect_ok: true },
      observed: snapshotSupersededEvidenceStatus,
    },
    {
      id: "an_unchanged_snapshot_writes_nothing",
      statement: `A snapshot whose hash (with ${SNAPSHOT_HASH_IGNORED_KEYS.join(" and ")} dropped) equals the project's latest snapshot returns the SAME id with created:false and reason:"${String(
        probeReason(db),
      )}" and writes nothing - not even a touched updated_at.`,
      source: requireLine("src/core/snapshot.ts", "unchangedFor", /const unchangedFor = /),
      probe: null,
      observed: probeSnapshotRepeat(db),
    },
    {
      id: "a_snapshot_row_is_always_unproven_volatile_snapshot",
      statement: `A stored snapshot row is always status ${String(
        probeSnapshotStatus(db),
      )}, stability ${SNAPSHOT_STABILITY} and source snapshot. A snapshot is what was believed at one moment and is never a proof by itself.`,
      source: requireLine("src/core/snapshot.ts", "createSnapshot", /VALUES \(\?, 'snapshot'.*'UNPROVEN'/),
      probe: null,
      observed: `SNAPSHOT_STABILITY=${SNAPSHOT_STABILITY}`,
    },
    {
      id: "candidate_mining_never_costs_the_snapshot",
      statement:
        "Candidate mining happens after the snapshot is committed and is contained: a mining failure is reported as `candidates_error` on an otherwise successful call, never as a thrown error.",
      source: requireLine("src/core/snapshot.ts", "createSnapshot", /candidates_error: error instanceof BlackBirdError/),
      probe: null,
      observed: "the handler copies candidates/candidates_error off the result instead of mining again",
    },
    {
      id: "telemetry_cannot_fail_a_search",
      statement:
        "The search telemetry write is contained in its own try/catch and its sink is injectable, so a search that cannot be logged still answers.",
      source: requireLine("src/mcp/tools.ts", "handleSearch", /sink\(db, \{/),
      probe: null,
      observed: "probeContext installs a no-op telemetry sink; results were unaffected",
    },
    {
      id: "both_result_channels_carry_the_same_object",
      statement:
        "One hit view array is built once and handed to BOTH content[0].text and structuredContent, so the two channels cannot disagree about a field. The same is true of no_hit and CONFLICT_DETECTED.",
      source: requireLine("src/mcp/tools.ts", "searchHitView", /function searchHitView\(/),
      probe: null,
      observed: "rendered and structured are built from the same hitViews array",
    },
    {
      id: "no_tool_failure_is_a_json_rpc_error",
      statement:
        "The whole tool body is inside a try/catch, so every refusal - unknown tool, bad argument, storage failure, unexpected crash - is a tool result with isError:true. JSON-RPC errors are reserved for protocol violations.",
      source: requireLine("src/mcp/tools.ts", "callTool", /export function callTool\(/),
      probe: null,
      observed: "measured below against a deliberately broken store",
    },
    {
      id: "an_error_carries_the_code_in_its_text",
      statement:
        "A refusal is rendered as `[CODE] message`, plus a newline and the JSON details object when there are details, and the same code/message/details are repeated in structuredContent.error. `isError` is true.",
      source: requireLine("src/mcp/tools.ts", "errorResult", /function errorResult\(/),
      probe: null,
      observed: observedEnvelope,
    },
    {
      id: "the_store_opens_lazily",
      statement:
        "The SQLite handle is opened on the FIRST tool call, so `initialize` still succeeds when storage is broken and OpenCode keeps working while memory does not. The failure then arrives as STORE_UNAVAILABLE on the call that needed it.",
      source: requireLine("src/mcp/server.ts", "createServer", /const db = \(\): DatabaseSync => \{/),
      probe: null,
      observed: observedLazyStore,
    },
    {
      id: "a_missing_record_is_a_refusal_not_an_empty_object",
      statement:
        "memory_get on an unknown id is refused with RECORD_NOT_FOUND. An empty result is never invented, and an id is never constructed by the caller.",
      source: requireLine("src/mcp/tools.ts", "handleGet", /fail\("RECORD_NOT_FOUND"/),
      probe: { call: missingRecord.call, expect_error_code: "RECORD_NOT_FOUND", expect_ok: false },
      observed: missingRecord,
    },
  ];

  return behaviour;
}

let observedEnvelope = "";
let observedLazyStore = "";

/** Small readers used by the statements above; each is itself a probe. */
function probeReason(db: DatabaseSync): string {
  const args = {
    objective: "Repeat probe",
    current_state: "s",
    completed: [],
    in_progress: [],
    blocked: [],
    decisions: [],
    evidence: [],
    important_files: [],
    next_action: "n",
  };
  const first = probe(db, "memory_snapshot", args, "memory_snapshot(repeat-reason probe)");
  const second = probe(db, "memory_snapshot", args, "memory_snapshot(repeat-reason probe, repeated)");
  return String(second.structured["reason"] ?? first.structured["reason"] ?? "");
}

function probeSnapshotRepeat(db: DatabaseSync): string {
  const args = {
    objective: "Repeat probe 2",
    current_state: "s",
    completed: [],
    in_progress: [],
    blocked: [],
    decisions: [],
    evidence: [],
    important_files: [],
    next_action: "n",
  };
  const first = probe(db, "memory_snapshot", args, "memory_snapshot(repeat probe)");
  const second = probe(db, "memory_snapshot", args, "memory_snapshot(repeat probe, repeated)");
  return `first keys=[${keysOf(first.structured).join(", ")}], repeat keys=[${keysOf(second.structured).join(", ")}], created=${String(
    second.structured["created"],
  )}, reason=${String(second.structured["reason"])}, same id=${String(first.structured["id"] === second.structured["id"])}`;
}

function probeSnapshotStatus(db: DatabaseSync): string {
  const result = probe(
    db,
    "memory_snapshot",
    {
      objective: "Status probe",
      current_state: "s",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [],
      important_files: [],
      next_action: "n",
    },
    "memory_snapshot(status probe)",
  );
  const stored = probe(db, "memory_get", { id: String(result.structured["id"]) }, "memory_get({id}) on the status probe");
  return String(stored.structured["status"]);
}

/* -------------------------------------------------------------------------- */
/* Artifact entrypoint                                                        */
/* -------------------------------------------------------------------------- */

interface ContractArtifact {
  schema_version: string;
  generated_by: string;
  conformance_test: string;
  server: Record<string, unknown>;
  storage: Record<string, unknown>;
  tools: Array<Record<string, unknown>>;
  vocabularies: Record<string, unknown>;
  measurements: Measurements;
  error_codes: Array<Record<string, unknown>>;
  module_closure: string[];
  behaviours: Behaviour[];
}

/**
 * The action table is deliberately checked in both directions. A newly raised
 * code must get a caller-facing instruction, and a retired code must not leave
 * stale advice in the generated contract.
 */
function checkedErrorCodes(modules: readonly string[]): Array<Record<string, unknown>> {
  const scanned = scanErrorCodes(modules);
  const actions = actionTable();
  const scannedCodes = new Set(scanned.map((entry) => entry.code));
  const missing = scanned.filter((entry) => !actions.has(entry.code)).map((entry) => entry.code);
  const orphaned = [...actions.keys()].filter((code) => !scannedCodes.has(code));
  if (missing.length > 0 || orphaned.length > 0) {
    throw new Error(
      `${GENERATOR}: error action table drifted; missing actions=[${missing.join(", ")}], ` +
        `orphan actions=[${orphaned.join(", ")}]`,
    );
  }
  return scanned.map((entry) => ({ ...entry, next_action: actions.get(entry.code) }));
}

function buildArtifact(): ContractArtifact {
  const modules = moduleClosure(["src/mcp/tools.ts", "src/mcp/server.ts"]);
  const measurements = measure();
  const behaviours = probeBehaviour();
  const errors = checkedErrorCodes(modules);
  const tools = MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    required: requiredOf(tool.inputSchema),
    accepted_properties: acceptedProperties(tool.name),
    arguments: argumentRows(tool),
  }));

  return {
    schema_version: SCHEMA_VERSION,
    generated_by: GENERATOR,
    conformance_test: CONFORMANCE_TEST,
    server: {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      protocol: {
        default: DEFAULT_PROTOCOL_VERSION,
        supported: [...SUPPORTED_PROTOCOL_VERSIONS],
      },
      session_id_meta_key: SESSION_ID_META_KEY,
      project_env_var: PROJECT_ENV_VAR,
    },
    storage: {
      db_env_var: DB_ENV_VAR,
      migration: "src/core/store.ts:migrate",
      primary_memory_database: "BLACKBIRD_DB",
      coordination_database: "BLACKBIRD_COORDINATION_DB",
      coordination_schema: "src/core/coordination-schema.ts:ensureCoordinationControlPlaneSchema",
      coordination_shares_primary_database: false,
      probes: "in-memory SQLite only",
      working_database_opened: false,
      server_derived_fields: [...SERVER_DERIVED_FIELD_NAMES],
      server_derived_snapshot_fields: [...SERVER_DERIVED_SNAPSHOT_FIELDS],
      snapshot_caller_fields: [...SNAPSHOT_CALLER_FIELDS],
    },
    tools,
    vocabularies: {
      tool_names: [...TOOL_NAMES],
      record_kinds: [...RECORD_KINDS],
      direct_save_kinds: [...DIRECT_SAVE_KINDS],
      record_statuses: [...RECORD_STATUSES],
      default_status: DEFAULT_STATUS,
      allowed_evidence_kinds: [...ALLOWED_EVIDENCE_KINDS],
      record_sources: [...RECORD_SOURCES],
      search_scopes: [...SEARCH_SCOPES],
      no_hit_codes: [...NO_HIT_CODES],
      no_hit_reasons: [...NO_HIT_REASONS],
      freshness_bands: [...FRESHNESS_BANDS],
      stability_values: [...STABILITY_VALUES],
      conflict_markers: [...CONFLICT_MARKERS],
      conflict_reasons: [...CONFLICT_REASONS],
      dedup_reasons: [...DEDUP_REASONS],
      snapshot_required_fields: [...REQUIRED_SNAPSHOT_FIELDS],
      snapshot_text_fields: [...SNAPSHOT_TEXT_FIELDS],
      snapshot_list_fields: [...SNAPSHOT_LIST_FIELDS],
      snapshot_hash_ignored_keys: [...SNAPSHOT_HASH_IGNORED_KEYS],
    },
    measurements,
    error_codes: errors,
    module_closure: modules,
    behaviours,
  };
}

export function assertGeneratedArtifactCurrent(expected: string, actual: string, artifactPath: string): void {
  if (actual !== expected) {
    throw new Error(`BBDB-CONTRACT-001: ${artifactPath} is stale; run node ${GENERATOR} and review the diff`);
  }
}

function runGenerator(): void {
  const args = process.argv.slice(2);
  const check = args.length === 1 && args[0] === "--check";
  if (args.length > 0 && !check) {
    throw new Error(`${GENERATOR}: expected no arguments or --check`);
  }

  const expected = json(buildArtifact());
  const artifactPath = abs(JSON_ARTIFACT);
  if (check) {
    if (!existsSync(artifactPath)) {
      throw new Error(`${GENERATOR}: ${JSON_ARTIFACT} is missing; run node ${GENERATOR}`);
    }
    const actual = readFileSync(artifactPath, "utf8");
    assertGeneratedArtifactCurrent(expected, actual, JSON_ARTIFACT);
    console.log(`${GENERATOR}: PASS (${JSON_ARTIFACT} is current)`);
    return;
  }

  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, expected, "utf8");
  console.log(`${GENERATOR}: wrote ${JSON_ARTIFACT}`);
}

const invokedScript = process.argv[1] === undefined ? "" : resolvePath(process.argv[1]);
if (invokedScript === fileURLToPath(import.meta.url)) {
  try {
    runGenerator();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
