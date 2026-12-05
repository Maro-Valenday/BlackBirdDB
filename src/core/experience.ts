/**
 * Deterministic Codebase Experience Engine V1-V3.
 *
 * The engine stores references and measured outcomes in a separate SQLite file.
 * Codebase Map remains the only source index: this module never builds a second
 * symbol/import index and never stores source bodies permanently.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CODEBASE_MAP_ANALYZER_VERSION,
  findCodebaseSymbol,
  getCodebaseFile,
  getCodebaseMapStats,
  resolveCodebaseMapRoot,
  searchCodebaseMap,
} from "./codebase-map.ts";
import { currentInvariantContext, listEngineeringInvariants } from "./engineering-invariants.ts";
import { searchErrorMemory } from "./error-memory.ts";
import { prepareReadOnlySnapshotInput, readonlySqliteUrl, type ReadOnlySnapshotInput } from "./read-only-snapshot.ts";
import { assertTestDatabasePathAllowed, BlackBirdError, dbPathFromEnv, fail } from "./store.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";
import { redactCredentials } from "./telemetry.ts";
import { canonicalJson, isoTimestamp, sha256Hex, tokenizeQuery } from "./text.ts";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { ObservabilityRuntime, SpanHandle } from "./observability-runtime.ts";

export const EXPERIENCE_SCHEMA_VERSION = 1;
export const EXPERIENCE_FORMULA_VERSION = "v3-smoothed-1";
export const EXPERIENCE_DB_ENV = "BBDB_EXPERIENCE_DB";
export const EXPERIENCE_DIR_ENV = "BBDB_EXPERIENCE_DIR";
export const EXPERIENCE_GLOBAL_PROJECT = "OpenCode-Global";
export const EXPERIENCE_OPERATIONS = Object.freeze(["search", "get", "prepare", "feedback", "stats", "skill_extract", "skill_evaluate", "skill_get", "skill_feedback", "skill_compose", "skill_deprecate", "skill_stats"] as const);
export const EXPERIENCE_REACTIONS = Object.freeze([
  "ACCEPTED_UNCHANGED", "ACCEPTED_MODIFIED", "REJECTED", "NOT_APPLIED",
] as const);
export const EXPERIENCE_OUTCOMES = Object.freeze([
  "TESTS_PASS", "TESTS_FAIL", "ROLLED_BACK", "UNVERIFIED",
] as const);
export const EXPERIENCE_EVIDENCE_LEVELS = Object.freeze([
  "caller_reported", "registered_source", "independently_observed",
] as const);
export const EXPERIENCE_SOURCE_TYPES = Object.freeze([
  "user", "file", "tool", "test", "model", "system",
] as const);
export type ExperienceOperation = (typeof EXPERIENCE_OPERATIONS)[number];
export type ExperienceReaction = (typeof EXPERIENCE_REACTIONS)[number];
export type ExperienceOutcome = (typeof EXPERIENCE_OUTCOMES)[number];
export type ExperienceEvidenceLevel = (typeof EXPERIENCE_EVIDENCE_LEVELS)[number];
export type ExperienceSourceType = (typeof EXPERIENCE_SOURCE_TYPES)[number];

export class ExperienceError extends BlackBirdError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = "ExperienceError";
  }
}

export interface ExperienceStore {
  db: DatabaseSyncType;
  path: string;
  storage?: "primary" | "separate_sqlite";
  readonly?: boolean;
  close(): void;
  isOpen(): boolean;
}

export interface ExperienceStoreOptions {
  path?: string;
  root?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  readonly?: boolean;
  /** Permit the server-owned primary BBDB path in the unified Core mode. */
  allowPrimary?: boolean;
}

export interface ExperienceSearchInput {
  db?: DatabaseSyncType;
  root: string;
  project: string;
  task: string;
  language?: string;
  framework?: string;
  changeType?: string;
  path?: string;
  symbol?: string;
  requirements?: string[];
  relatedErrors?: string[];
  limit?: number;
  now?: Date;
  mapCacheDir?: string;
  /** Return only already-materialized precedents without writing the experience store. */
  persistCandidates?: boolean;
  observability?: ObservabilityRuntime;
}

export interface ExperienceGetInput {
  id: string;
  root?: string;
  project?: string;
  now?: Date;
  mapCacheDir?: string;
  observability?: ObservabilityRuntime;
}

export interface ExperiencePrepareInput {
  id: string;
  root: string;
  project: string;
  task?: string;
  targetPath?: string;
  targetSymbol?: string;
  slotValues?: Record<string, string>;
  now?: Date;
  mapCacheDir?: string;
  observability?: ObservabilityRuntime;
}

export interface ExperienceFeedbackInput {
  recommendationId: string;
  project: string;
  reaction: unknown;
  outcome: unknown;
  evidenceLevel: unknown;
  sourceType: unknown;
  sourceRef?: unknown;
  appliedDiffHash?: unknown;
  evidenceKind?: unknown;
  evidence?: unknown;
  failureReason?: unknown;
  now?: Date;
  observability?: ObservabilityRuntime;
}

const MAX_RESULT_LIMIT = 3;
const MAX_QUERY_LIMIT = 20;
const MAX_CANDIDATES = 48;
const MAX_SNIPPET_CHARS = 6000;
const MAX_RESPONSE_SNIPPET_CHARS = 900;
const MAX_PATCH_DIFF_CHARS = 12000;
const MAX_TASK_CHARS = 1200;
const MAX_FIELD_CHARS = 500;
const MIN_MATCH_SCORE = 0.18;
export const EXPERIENCE_ROW_LIMITS = Object.freeze({
  experience_precedents: 2048,
  experience_recommendations: 4096,
  experience_feedback: 8192,
  experience_rating_history: 16384,
});

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

function asString(value: unknown, field: string, max = MAX_FIELD_CHARS, required = false): string | null {
  if (value === undefined || value === null) {
    if (required) fail("EXPERIENCE_FIELD_INVALID", `${field} is required`, { field });
    return null;
  }
  if (typeof value !== "string") fail("EXPERIENCE_FIELD_INVALID", `${field} must be a string`, { field });
  const redacted = redactCredentials(value).trim();
  if (redacted === "") {
    if (required) fail("EXPERIENCE_FIELD_INVALID", `${field} must not be empty`, { field });
    return null;
  }
  if (Array.from(redacted).length > max) fail("EXPERIENCE_FIELD_INVALID", `${field} exceeds ${max} characters`, { field, max });
  return redacted;
}

function json(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function nowIso(now?: Date): string { return isoTimestamp(now ?? new Date()); }

function rootIdentity(root: string): string {
  const normalized = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return sha256Hex(normalized).slice(0, 32);
}

function pathInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function realProspectivePath(path: string): string {
  let ancestor = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    suffix.unshift(basename(ancestor));
    ancestor = parent;
  }
  try {
    return resolve(realpathSync.native(ancestor), ...suffix);
  } catch {
    // The later filesystem operation reports an inaccessible path; preserve
    // the lexical value here so the containment check remains deterministic.
    return resolve(path);
  }
}

function limitValue(value: number | undefined): number {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_RESULT_LIMIT)) {
    throw new ExperienceError("EXPERIENCE_LIMIT_INVALID", `limit must be an integer from 1 through ${MAX_RESULT_LIMIT}`, { limit: value });
  }
  return value ?? 3;
}

function assertPathOutsideRoot(path: string, root?: string): void {
  if (root === undefined) return;
  const canonicalRoot = realProspectivePath(root);
  const candidate = realProspectivePath(path);
  if (pathInside(canonicalRoot, candidate)) {
    throw new ExperienceError("EXPERIENCE_DB_IN_PROJECT", "the experience database must be outside the indexed project", {
      root: canonicalRoot,
    });
  }
}

function pathKey(path: string): string {
  const canonical = realProspectivePath(path);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function fileIdentity(path: string): string | null {
  try {
    const stat = statSync(path);
    const dev = Number(stat.dev), ino = Number(stat.ino);
    return Number.isFinite(dev) && Number.isFinite(ino) && (dev !== 0 || ino !== 0) ? `${dev}:${ino}` : null;
  } catch { return null; }
}

function isExactPrimaryPath(path: string, primary: string): boolean {
  if (pathKey(path) !== pathKey(primary)) return false;
  const pathIdentity = fileIdentity(path), primaryIdentity = fileIdentity(primary);
  return pathIdentity === null || primaryIdentity === null || pathIdentity === primaryIdentity;
}

function assertPathNotPrimary(path: string, options: ExperienceStoreOptions): void {
  const primary = dbPathFromEnv(options.env ?? process.env, options.cwd ?? process.cwd());
  if (options.allowPrimary === true && isExactPrimaryPath(path, primary)) return;
  if (pathKey(path) === pathKey(primary) || (fileIdentity(path) !== null && fileIdentity(path) === fileIdentity(primary))) {
    throw new ExperienceError("EXPERIENCE_DB_PRIMARY_FORBIDDEN", "the experience database must not use the primary BBDB path", {
      experience_path: realProspectivePath(path),
      primary_path: realProspectivePath(primary),
    });
  }
}

function resolveExperiencePath(options: ExperienceStoreOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = options.path ?? env[EXPERIENCE_DB_ENV];
  const base = env.LOCALAPPDATA ?? env.XDG_DATA_HOME ?? env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  const configuredDir = env[EXPERIENCE_DIR_ENV];
  const raw = configured && configured.trim() !== ""
    ? configured.trim()
    : configuredDir && configuredDir.trim() !== ""
      ? join(configuredDir.trim(), "experience.sqlite")
      : join(base, "blackbird-db-cluster", "experience.sqlite");
  const path = isAbsolute(raw) ? resolve(raw) : resolve(options.cwd ?? process.cwd(), raw);
  const primary = dbPathFromEnv(env, options.cwd ?? process.cwd());
  // Unified Core mode may intentionally place the primary DB below the
  // indexed root (for example ./data/blackbird.db). Permit only that exact,
  // canonical primary path; every other database must remain outside the root.
  const isAllowedPrimary = options.allowPrimary === true && isExactPrimaryPath(path, primary);
  if (!isAllowedPrimary) assertPathOutsideRoot(path, options.root);
  assertPathNotPrimary(path, options);
  const parent = dirname(path);
  if (existsSync(parent) && !statSync(parent).isDirectory()) {
    throw new ExperienceError("EXPERIENCE_DB_INVALID", "the experience database parent must be a directory");
  }
  if (existsSync(path)) {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("not a regular file");
    } catch {
      throw new ExperienceError("EXPERIENCE_DB_LINK_INVALID", "the experience database must be a regular local file");
    }
  }
  guardDiagnosticPath({ env, path, readonly: options.readonly === true });
  return path;
}

function createExperienceSchema(db: DatabaseSyncType): void {
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE experience_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE experience_precedents (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('project','global')),
        project TEXT NOT NULL,
        root_key TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        source_path TEXT NOT NULL,
        symbol TEXT,
        symbol_kind TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        source_hash TEXT NOT NULL,
        analyzer_version TEXT NOT NULL,
        language TEXT NOT NULL,
        framework TEXT NOT NULL,
        change_type TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        related_tests_json TEXT NOT NULL,
        invariant_refs_json TEXT NOT NULL,
        constraints_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX experience_precedents_scope ON experience_precedents(scope, project, active);
      CREATE INDEX experience_precedents_source ON experience_precedents(source_path, symbol);
      CREATE TABLE experience_recommendations (
        id TEXT PRIMARY KEY,
        precedent_id TEXT NOT NULL REFERENCES experience_precedents(id),
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        task_hash TEXT NOT NULL,
        task_preview TEXT NOT NULL,
        status TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        score_v1 REAL NOT NULL,
        score_v3 REAL NOT NULL,
        factors_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX experience_recommendations_project ON experience_recommendations(project, updated_at);
      CREATE TABLE experience_feedback (
        id TEXT PRIMARY KEY,
        recommendation_id TEXT NOT NULL REFERENCES experience_recommendations(id),
        precedent_id TEXT NOT NULL REFERENCES experience_precedents(id),
        project TEXT NOT NULL,
        reaction TEXT NOT NULL,
        outcome TEXT NOT NULL,
        evidence_level TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_ref TEXT,
        applied_diff_hash TEXT,
        evidence_kind TEXT,
        evidence TEXT,
        failure_reason TEXT,
        dedupe_key TEXT NOT NULL UNIQUE,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX experience_feedback_rating ON experience_feedback(precedent_id, project, occurred_at);
      CREATE TABLE experience_ratings (
        precedent_id TEXT NOT NULL REFERENCES experience_precedents(id),
        project TEXT NOT NULL,
        score_v1 REAL NOT NULL,
        score_v3 REAL NOT NULL,
        weighted_observations REAL NOT NULL,
        pass_weight REAL NOT NULL,
        fail_weight REAL NOT NULL,
        unverified_weight REAL NOT NULL,
        reaction_bias REAL NOT NULL,
        observation_count INTEGER NOT NULL,
        formula_version TEXT NOT NULL,
        last_calculated_at TEXT NOT NULL,
        PRIMARY KEY(precedent_id, project)
      );
      CREATE TABLE experience_rating_history (
        id TEXT PRIMARY KEY,
        precedent_id TEXT NOT NULL,
        project TEXT NOT NULL,
        trigger_feedback_id TEXT,
        score_v1 REAL NOT NULL,
        score_v3 REAL NOT NULL,
        weighted_observations REAL NOT NULL,
        explanation_json TEXT NOT NULL,
        calculated_at TEXT NOT NULL
      );
      CREATE INDEX experience_rating_history_lookup ON experience_rating_history(precedent_id, project, calculated_at);
      CREATE TABLE experience_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO experience_meta(key,value) VALUES ('schema_version','1'), ('formula_version', 'v3-smoothed-1');
    `);
    db.prepare("INSERT INTO experience_schema_migrations(version, applied_at) VALUES (?, ?)").run(1, nowIso());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

function assertExperienceSchema(db: DatabaseSyncType, path: string): void {
  try {
    const check = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const version = db.prepare("SELECT value FROM experience_meta WHERE key='schema_version'").get() as { value?: unknown } | undefined;
    if (check?.["quick_check"] !== "ok" || String(version?.value ?? "") !== String(EXPERIENCE_SCHEMA_VERSION)) throw new Error("invalid schema");
  } catch {
    throw new ExperienceError("EXPERIENCE_DB_INVALID", `the experience database cannot be read at ${path}; use a fresh dedicated path`, { path });
  }
}

export function openExperienceStore(options: ExperienceStoreOptions = {}): ExperienceStore {
  const path = resolveExperiencePath(options);
  assertTestDatabasePathAllowed(path, options.env ?? process.env);
  const readonly = options.readonly === true;
  const sharedPrimary = options.allowPrimary === true && pathKey(path) === pathKey(dbPathFromEnv(options.env ?? process.env, options.cwd ?? process.cwd()));
  if (readonly && !existsSync(path)) {
    throw new ExperienceError("EXPERIENCE_DB_UNAVAILABLE", "the separate experience database is not available for read-only access");
  }
  if (!readonly) mkdirSync(dirname(path), { recursive: true });
  let snapshot: ReadOnlySnapshotInput | null = null;
  const connectionPath = readonly ? (snapshot = prepareReadOnlySnapshotInput(path)).path : path;
  let db: DatabaseSyncType;
  try { db = new DatabaseSync(readonly ? readonlySqliteUrl(snapshot!) : connectionPath, { readOnly: readonly }); }
  catch {
    snapshot?.cleanup?.();
    throw new ExperienceError("EXPERIENCE_DB_UNAVAILABLE", "the separate experience database could not be opened");
  }
  let closed = false;
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_meta'").get() !== undefined;
    if (!exists && readonly) throw new ExperienceError("EXPERIENCE_DB_INVALID", "the experience database has no readable schema");
    if (!exists && sharedPrimary) throw new ExperienceError("EXPERIENCE_PRIMARY_SCHEMA_REQUIRED", "the primary database is missing migration V17 unified Experience tables");
    if (!exists) createExperienceSchema(db);
    else assertExperienceSchema(db, path);
    if (sharedPrimary) {
      const migrated = db.prepare("SELECT 1 FROM schema_migrations WHERE version=17").get();
      if (migrated === undefined) throw new ExperienceError("EXPERIENCE_PRIMARY_SCHEMA_REQUIRED", "the primary database is not recorded at migration V17");
    }
    return {
      db,
      path,
      storage: sharedPrimary ? "primary" : "separate_sqlite",
      readonly,
      close(): void {
        if (closed) return;
        closed = true;
        try { db.close(); } catch { /* idempotent for callers */ }
        snapshot?.cleanup?.();
      },
      isOpen(): boolean { return !closed; },
    };
  } catch (error) {
    try { db.close(); } catch { /* preserve original */ }
    snapshot?.cleanup?.();
    throw error;
  }
}

function readSource(root: string, relativePath: string): { path: string; text: string } {
  const canonicalRoot = resolveCodebaseMapRoot(root);
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  const absolute = resolve(canonicalRoot, normalized);
  if (!pathInside(canonicalRoot, absolute)) throw new ExperienceError("EXPERIENCE_SOURCE_INVALID", "source path escapes the selected root");
  try {
    const text = readFileSync(absolute, "utf8");
    return { path: normalized, text };
  } catch {
    throw new ExperienceError("EXPERIENCE_SOURCE_UNAVAILABLE", `source file ${normalized} could not be read`, { path: normalized });
  }
}

function sourceHash(text: string): string { return sha256Hex(text); }

function linesOf(text: string, start: number, end: number): string {
  const lines = text.split(/\r?\n/);
  return lines.slice(Math.max(0, start - 1), Math.max(start, end)).join("\n");
}

function boundedSnippet(text: string, max = MAX_SNIPPET_CHARS): string {
  const redacted = redactCredentials(text);
  return Array.from(redacted).slice(0, max).join("");
}

function responseSnippet(text: string): string {
  const bounded = boundedSnippet(text, MAX_RESPONSE_SNIPPET_CHARS);
  return bounded.length < text.length ? `${bounded}...` : bounded;
}

function assertStorageCapacity(db: DatabaseSyncType, table: keyof typeof EXPERIENCE_ROW_LIMITS): void {
  const limit = EXPERIENCE_ROW_LIMITS[table];
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
  const count = Number(row?.n ?? 0);
  if (count >= limit) {
    throw new ExperienceError("EXPERIENCE_STORAGE_LIMIT", `${table} has reached its bounded storage limit`, { table, count, limit });
  }
}

function packageSignals(root: string): { language: string; framework: string } {
  let deps: Record<string, unknown> = {};
  try {
    const packageJson = readFileSync(join(resolveCodebaseMapRoot(root), "package.json"), "utf8");
    const parsed = JSON.parse(packageJson) as Record<string, unknown>;
    for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
      const value = parsed[key];
      if (value && typeof value === "object" && !Array.isArray(value)) deps = { ...deps, ...(value as Record<string, unknown>) };
    }
  } catch { /* package.json is optional */ }
  const names = Object.keys(deps).filter((name) => !name.toLowerCase().includes("token") && !name.toLowerCase().includes("key"));
  const known = names.filter((name) => /react|vue|svelte|express|fastify|vitest|jest|mocha|typescript|sqlite|node:test|next|nuxt|koa/i.test(name));
  return { language: "typescript/javascript", framework: known.slice(0, 8).join(",") };
}

function compatibleSignal(requested: string | undefined, actual: string): boolean {
  if (requested === undefined || requested.trim() === "") return true;
  if (actual.trim() === "") return false;
  const wanted = new Set(tokenizeQuery(requested).map((term) => term.toLowerCase()));
  const available = new Set(tokenizeQuery(actual).map((term) => term.toLowerCase()));
  return [...wanted].some((term) => available.has(term));
}

function pathTerms(path: string): string[] { return tokenizeQuery(path.replace(/[\\/_.-]+/g, " ")); }

function extractObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function extractArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item)) : [];
}

interface Candidate {
  path: string;
  symbol: string | null;
  symbolKind: string;
  lineStart: number;
  lineEnd: number;
  relatedTests: Array<Record<string, unknown>>;
  snippet: string;
  sourceHash: string;
  scoreV1: number;
  reasons: Array<Record<string, unknown>>;
  freshness: "current" | "unknown";
  language: string;
  framework: string;
  changeType: string;
  invariants: Array<Record<string, unknown>>;
}

function invariantMatches(task: string, path: string): Array<Record<string, unknown>> {
  const all = listEngineeringInvariants(undefined, 20);
  const terms = new Set([...tokenizeQuery(task), ...pathTerms(path)].map((term) => term.toLowerCase()));
  const selected = all.filter((item) => {
    const text = `${item.id} ${item.scope} ${item.statement} ${item.references.implementation.join(" ")} ${item.references.tests.join(" ")}`.toLowerCase();
    return item.id.includes("EXPERIENCE") || [...terms].some((term) => term.length > 3 && text.includes(term));
  }).slice(0, 6);
  return selected.map((item) => ({ id: item.id, status: item.status, severity: item.severity, statement: item.statement }));
}

function buildScore(input: { task: string; path: string; symbol: string | null; kind: string; relatedTests: Array<Record<string, unknown>>; language: string; framework: string; changeType: string; requestedPath?: string; requestedSymbol?: string; invariants: Array<Record<string, unknown>> }): { score: number; reasons: Array<Record<string, unknown>> } {
  const queryTerms = new Set(tokenizeQuery(`${input.task} ${input.changeType} ${input.requestedPath ?? ""} ${input.requestedSymbol ?? ""}`).map((term) => term.toLowerCase()));
  const candidateTerms = new Set([...pathTerms(input.path), ...(input.symbol ? tokenizeQuery(input.symbol) : []), ...tokenizeQuery(input.kind), ...tokenizeQuery(input.framework)] .map((term) => term.toLowerCase()));
  const overlap = queryTerms.size === 0 ? 0 : [...queryTerms].filter((term) => candidateTerms.has(term)).length / queryTerms.size;
  const reasons: Array<Record<string, unknown>> = [{ feature: "lexical_structure_overlap", value: Number(overlap.toFixed(4)), contribution: Number((overlap * 0.42).toFixed(4)), evidence: "heuristic" }];
  let score = overlap * 0.42;
  if (input.requestedSymbol !== undefined && input.symbol?.toLowerCase() === input.requestedSymbol.toLowerCase()) { score += 0.2; reasons.push({ feature: "exact_symbol", value: true, contribution: 0.2, evidence: "static_declaration" }); }
  if (input.requestedPath !== undefined && input.path.toLowerCase() === input.requestedPath.replace(/\\/g, "/").toLowerCase()) { score += 0.16; reasons.push({ feature: "exact_path", value: true, contribution: 0.16, evidence: "indexed_file_path" }); }
  if (input.relatedTests.length > 0) { score += 0.09; reasons.push({ feature: "related_tests", value: input.relatedTests.length, contribution: 0.09, evidence: "static_test_import_or_heuristic" }); }
  if (input.framework !== "") { score += 0.05; reasons.push({ feature: "known_project_dependencies", value: input.framework, contribution: 0.05, evidence: "package_metadata" }); }
  if (input.invariants.length > 0) { score += 0.04; reasons.push({ feature: "matching_invariants", value: input.invariants.map((item) => item.id), contribution: 0.04, evidence: "confirmed_catalog" }); }
  if (input.kind === "function" || input.kind === "method") { score += 0.04; reasons.push({ feature: "implementation_symbol", value: input.kind, contribution: 0.04, evidence: "static_declaration" }); }
  return { score: clamp(score), reasons };
}

function precedentId(scope: string, project: string, rootKey: string, candidate: Candidate): string {
  return `exp_${sha256Hex(canonicalJson({ scope, project, rootKey, path: candidate.path, symbol: candidate.symbol, hash: candidate.sourceHash })).slice(0, 24)}`;
}

function insertOrUpdatePrecedent(db: DatabaseSyncType, candidate: Candidate, rootKey: string, project: string, now: string): string {
  const id = precedentId("project", project, rootKey, candidate);
  const existing = db.prepare("SELECT 1 FROM experience_precedents WHERE id=?").get(id);
  if (existing === undefined) assertStorageCapacity(db, "experience_precedents");
  const summary = `${candidate.symbol ?? candidate.path} in ${candidate.path}`;
  db.prepare(`INSERT INTO experience_precedents
    (id,scope,project,root_key,title,summary,source_path,symbol,symbol_kind,line_start,line_end,source_hash,analyzer_version,language,framework,change_type,tags_json,related_tests_json,invariant_refs_json,constraints_json,active,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title, summary=excluded.summary, line_start=excluded.line_start, line_end=excluded.line_end, source_hash=excluded.source_hash, analyzer_version=excluded.analyzer_version, language=excluded.language, framework=excluded.framework, change_type=excluded.change_type, tags_json=excluded.tags_json, related_tests_json=excluded.related_tests_json, invariant_refs_json=excluded.invariant_refs_json, constraints_json=excluded.constraints_json, active=1, updated_at=excluded.updated_at`).run(
    id, "project", project, rootKey, candidate.symbol ?? candidate.path, summary, candidate.path, candidate.symbol,
    candidate.symbolKind, candidate.lineStart, candidate.lineEnd, candidate.sourceHash, CODEBASE_MAP_ANALYZER_VERSION,
    candidate.language, candidate.framework, candidate.changeType, json([]), json(candidate.relatedTests), json(candidate.invariants.map((item) => item.id)), json([]), now, now,
  );
  return id;
}

function rowToPrecedent(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row["id"], scope: row["scope"], project: row["project"], root_key: row["root_key"], title: row["title"], summary: row["summary"],
    source: { path: row["source_path"], symbol: row["symbol"] ?? null, symbol_kind: row["symbol_kind"], line_start: Number(row["line_start"]), line_end: Number(row["line_end"]), source_hash: row["source_hash"], analyzer_version: row["analyzer_version"] },
    applicability: { language: row["language"], framework: row["framework"], change_type: row["change_type"], tags: parseJson(row["tags_json"], []), constraints: parseJson(row["constraints_json"], []) },
    related_tests: parseJson(row["related_tests_json"], []),
    invariant_refs: parseJson(row["invariant_refs_json"], []),
    active: Number(row["active"]) === 1,
    created_at: row["created_at"], updated_at: row["updated_at"],
  };
}

function ratingRow(db: DatabaseSyncType, precedentIdValue: string, project: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM experience_ratings WHERE precedent_id=? AND project=?").get(precedentIdValue, project) as Record<string, unknown> | undefined;
}

function feedbackWeight(level: ExperienceEvidenceLevel): number {
  if (level === "independently_observed") return 1;
  if (level === "registered_source") return 0.75;
  return 0.5;
}

function recalculateRating(db: DatabaseSyncType, precedentIdValue: string, project: string, baseScore: number, triggerId: string | null, now: string): Record<string, unknown> {
  const rows = db.prepare("SELECT * FROM experience_feedback WHERE precedent_id=? AND project=? ORDER BY occurred_at,id").all(precedentIdValue, project) as Array<Record<string, unknown>>;
  const bySource = new Map<string, number>();
  let pass = 0; let fail = 0; let unverified = 0; let reactionBias = 0;
  for (const row of rows) {
    const source = String(row["source_ref"] ?? row["source_type"] ?? "unknown");
    const used = bySource.get(source) ?? 0;
    const weight = Math.min(feedbackWeight(String(row["evidence_level"]) as ExperienceEvidenceLevel), Math.max(0, 1.5 - used));
    bySource.set(source, used + weight);
    const outcome = String(row["outcome"]);
    if (outcome === "TESTS_PASS") pass += weight;
    else if (outcome === "TESTS_FAIL" || outcome === "ROLLED_BACK") fail += weight;
    else unverified += weight;
    const reaction = String(row["reaction"]);
    reactionBias += reaction === "ACCEPTED_UNCHANGED" ? 0.05 * weight : reaction === "ACCEPTED_MODIFIED" ? 0.02 * weight : reaction === "REJECTED" ? -0.03 * weight : 0;
  }
  const weighted = pass + fail + unverified;
  const success = (1 + pass) / (2 + pass + fail);
  const confidence = clamp(weighted / 5);
  const score = clamp(0.5 + (success - 0.5) * confidence + clamp(reactionBias / Math.max(1, weighted), -0.05, 0.05));
  const old = ratingRow(db, precedentIdValue, project);
  db.prepare(`INSERT INTO experience_ratings(precedent_id,project,score_v1,score_v3,weighted_observations,pass_weight,fail_weight,unverified_weight,reaction_bias,observation_count,formula_version,last_calculated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(precedent_id,project) DO UPDATE SET score_v1=excluded.score_v1,score_v3=excluded.score_v3,weighted_observations=excluded.weighted_observations,pass_weight=excluded.pass_weight,fail_weight=excluded.fail_weight,unverified_weight=excluded.unverified_weight,reaction_bias=excluded.reaction_bias,observation_count=excluded.observation_count,formula_version=excluded.formula_version,last_calculated_at=excluded.last_calculated_at`).run(
    precedentIdValue, project, baseScore, score, weighted, pass, fail, unverified, reactionBias, rows.length, EXPERIENCE_FORMULA_VERSION, now,
  );
  db.prepare(`INSERT INTO experience_rating_history(id,precedent_id,project,trigger_feedback_id,score_v1,score_v3,weighted_observations,explanation_json,calculated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    `rating_${randomUUID().replace(/-/g, "")}`, precedentIdValue, project, triggerId,
    baseScore, score, weighted, json({ formula: EXPERIENCE_FORMULA_VERSION, pass_weight: pass, fail_weight: fail, unverified_weight: unverified, reaction_bias: reactionBias, confidence }), now,
  );
  return { score_v1: baseScore, score_v3: score, weighted_observations: weighted, pass_weight: pass, fail_weight: fail, unverified_weight: unverified, reaction_bias: reactionBias, observation_count: rows.length, formula_version: EXPERIENCE_FORMULA_VERSION, confidence, previous_score_v3: old?.["score_v3"] ?? null };
}

function candidateFromMap(root: string, item: Record<string, unknown>, signals: { language: string; framework: string }, input: ExperienceSearchInput): Candidate | null {
  if (!compatibleSignal(input.language, signals.language) || !compatibleSignal(input.framework, signals.framework)) return null;
  let path = typeof item["path"] === "string" ? String(item["path"]) : null;
  let symbol = typeof item["name"] === "string" ? String(item["name"]) : null;
  let kind = typeof item["symbol_kind"] === "string" ? String(item["symbol_kind"]) : "file";
  let lineStart = Number(item["line_start"] ?? 1);
  let lineEnd = Number(item["line_end"] ?? lineStart);
  let tests = extractArray(item["related_tests"]);
  if (path === null) return null;
  if (symbol === null || kind === "file") {
    try {
      const file = getCodebaseFile(root, path, { limit: 6, cacheDir: input.mapCacheDir });
      const details = extractObject(file["file"]);
      const symbols = extractArray(details["symbols"]);
      const chosen = symbols.find((entry) => entry["exported"] === true) ?? symbols[0];
      if (chosen !== undefined) {
        symbol = typeof chosen["name"] === "string" ? String(chosen["name"]) : null;
        kind = typeof chosen["kind"] === "string" ? String(chosen["kind"]) : "file";
        lineStart = Number(chosen["line_start"] ?? lineStart);
        lineEnd = Number(chosen["line_end"] ?? lineEnd);
      }
      const relations = extractObject(details["relations"]);
      tests = extractArray(relations["related_tests"]);
    } catch { return null; }
  }
  try {
    const source = readSource(root, path);
    const snippet = linesOf(source.text, lineStart, lineEnd);
    const invariants = invariantMatches(input.task, path);
    const changeType = input.changeType ?? (kind === "test" ? "test" : "implementation");
    const scored = buildScore({ task: input.task, path, symbol, kind, relatedTests: tests, language: signals.language, framework: input.framework ?? signals.framework, changeType, requestedPath: input.path, requestedSymbol: input.symbol, invariants });
    return { path, symbol, symbolKind: kind, lineStart, lineEnd, relatedTests: tests, snippet, sourceHash: sourceHash(source.text), scoreV1: scored.score, reasons: scored.reasons, freshness: "current", language: signals.language, framework: signals.framework, changeType, invariants };
  } catch { return null; }
}

function storedGlobalCandidates(db: DatabaseSyncType, input: ExperienceSearchInput, rootKey: string, signals: { language: string; framework: string }): Array<Candidate & { storedId: string }> {
  const rows = db.prepare("SELECT * FROM experience_precedents WHERE scope='global' AND active=1 ORDER BY updated_at DESC LIMIT 40").all() as Array<Record<string, unknown>>;
  const terms = new Set(tokenizeQuery(`${input.task} ${input.changeType ?? ""} ${input.language ?? signals.language} ${input.framework ?? signals.framework}`).map((term) => term.toLowerCase()));
  return rows.map((row) => {
    const candidateTerms = new Set(tokenizeQuery(`${row["title"]} ${row["source_path"]} ${row["symbol"] ?? ""} ${row["language"]} ${row["framework"]} ${row["change_type"]}`).map((term) => term.toLowerCase()));
    const overlap = terms.size === 0 ? 0 : [...terms].filter((term) => candidateTerms.has(term)).length / terms.size;
    const related = parseJson<Array<Record<string, unknown>>>(row["related_tests_json"], []);
    const invariants = parseJson<Array<Record<string, unknown>>>(row["invariant_refs_json"], []).map((id) => ({ id: id["id"] ?? id, status: "CONFIRMED" }));
    return { storedId: String(row["id"]), path: String(row["source_path"]), symbol: row["symbol"] === null ? null : String(row["symbol"]), symbolKind: String(row["symbol_kind"]), lineStart: Number(row["line_start"]), lineEnd: Number(row["line_end"]), relatedTests: related, snippet: "", sourceHash: String(row["source_hash"]), scoreV1: clamp(overlap * 0.55 + 0.1), reasons: [{ feature: "global_transferable_match", value: Number(overlap.toFixed(4)), contribution: Number((overlap * 0.55).toFixed(4)), evidence: "heuristic" }], freshness: "unknown", language: String(row["language"]), framework: String(row["framework"]), changeType: String(row["change_type"]), invariants };
  }).filter((candidate) => candidate.scoreV1 >= MIN_MATCH_SCORE && compatibleSignal(input.language, candidate.language) && compatibleSignal(input.framework, candidate.framework) && (candidate.language === signals.language || candidate.language === ""));
}

function loadPrecedent(db: DatabaseSyncType, id: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM experience_precedents WHERE id=? AND active=1").get(id) as Record<string, unknown> | undefined;
  if (row === undefined) throw new ExperienceError("EXPERIENCE_NOT_FOUND", `no active experience precedent ${id} exists`, { id });
  return row;
}

function assertPrecedentScope(row: Record<string, unknown>, id: string, project: string | undefined, root?: string): void {
  if (String(row["scope"]) !== "project") return;
  if (project === undefined) {
    throw new ExperienceError("EXPERIENCE_PROJECT_REQUIRED", "project is required to read a project-scoped precedent", { id });
  }
  if (String(row["project"]) !== project) {
    throw new ExperienceError("EXPERIENCE_SCOPE_MISMATCH", "the precedent is not in the requested project scope", { precedent_id: id, project });
  }
  if (root !== undefined && row["root_key"] !== null && String(row["root_key"]) !== rootIdentity(resolveCodebaseMapRoot(root))) {
    throw new ExperienceError("EXPERIENCE_SCOPE_MISMATCH", "the precedent is not from the requested codebase root", { precedent_id: id, project });
  }
}

function recommendationId(): string { return `rec_${randomUUID().replace(/-/g, "").slice(0, 24)}`; }

function currentSourceState(root: string, row: Record<string, unknown>, mapCacheDir?: string): { freshness: "current" | "stale"; source: string; snippet: string; hash: string; symbol: Record<string, unknown> | null } {
  const stats = getCodebaseMapStats(root, { verifyFreshness: true, cacheDir: mapCacheDir });
  const freshness = extractObject(stats["freshness_check"])["freshness"];
  if (freshness !== "current_at_check") throw new ExperienceError("STALE_SOURCE", "the Codebase Map or source tree changed; refresh and search again", { freshness });
  const path = String(row["source_path"]);
  const file = getCodebaseFile(root, path, { limit: 20, cacheDir: mapCacheDir });
  const fileDetails = extractObject(file["file"]);
  const symbols = extractArray(fileDetails["symbols"]);
  const symbolName = row["symbol"] === null ? null : String(row["symbol"]);
  const symbol = symbolName === null ? null : symbols.find((item) => String(item["name"]) === symbolName) ?? null;
  if (symbolName !== null && symbol === null) throw new ExperienceError("STALE_SOURCE", `symbol ${symbolName} is no longer present in ${path}`, { path, symbol: symbolName });
  const source = readSource(root, path);
  const hash = sourceHash(source.text);
  if (hash !== String(row["source_hash"])) throw new ExperienceError("STALE_SOURCE", "the precedent source fingerprint changed; search again", { path, expected: row["source_hash"], actual: hash });
  const start = Number(symbol?.["line_start"] ?? row["line_start"]);
  const end = Number(symbol?.["line_end"] ?? row["line_end"]);
  return { freshness: "current", source: source.text, snippet: linesOf(source.text, start, end), hash, symbol };
}

function searchExperienceImpl(input: ExperienceSearchInput, store: ExperienceStore): Record<string, unknown> {
  const task = asString(input.task, "task", MAX_TASK_CHARS, true) as string;
  const root = resolveCodebaseMapRoot(input.root);
  const limit = limitValue(input.limit);
  const project = asString(input.project, "project", 200, true) as string;
  const rootKey = rootIdentity(root);
  const stats = getCodebaseMapStats(root, { verifyFreshness: true, cacheDir: input.mapCacheDir });
  const freshness = extractObject(stats["freshness_check"]);
  if (freshness["freshness"] !== "current_at_check") {
    return { operation: "search", status: "STALE_SOURCE", project, root_key: rootKey, candidates: [], codebase_map_matches: [], freshness_check: freshness, limitations: ["Search does not return stale source references; refresh Codebase Map and retry."] };
  }
  const signals = packageSignals(root);
  const query = [task, input.path ?? "", input.symbol ?? "", input.changeType ?? "", ...(input.requirements ?? [])].filter(Boolean).join(" ");
  const map = searchCodebaseMap(root, query, { limit: Math.min(MAX_QUERY_LIMIT, MAX_CANDIDATES), cacheDir: input.mapCacheDir });
  const rows = extractArray(map["results"]);
  const discovered = new Map<string, Candidate>();
  for (const item of rows) {
    const candidate = candidateFromMap(root, item, signals, { ...input, task, project });
    if (candidate !== null) discovered.set(`${candidate.path}|${candidate.symbol ?? ""}|${candidate.sourceHash}`, candidate);
  }
  if (input.symbol !== undefined) {
    const exact = findCodebaseSymbol(root, input.symbol, { limit: MAX_QUERY_LIMIT, cacheDir: input.mapCacheDir });
    for (const item of extractArray(exact["results"])) {
      const candidate = candidateFromMap(root, item, signals, { ...input, task, project });
      if (candidate !== null) discovered.set(`${candidate.path}|${candidate.symbol ?? ""}|${candidate.sourceHash}`, candidate);
    }
  }
  const candidates = [...discovered.values()];
  const now = nowIso(input.now);
  const materialized = candidates.flatMap((candidate) => {
    const id = precedentId("project", project, rootKey, candidate);
    if (input.persistCandidates === false) {
      const existing = store.db.prepare("SELECT active FROM experience_precedents WHERE id=?").get(id) as { active?: unknown } | undefined;
      if (existing === undefined || Number(existing.active) !== 1) return [];
    } else {
      insertOrUpdatePrecedent(store.db, candidate, rootKey, project, now);
    }
    const rating = ratingRow(store.db, id, project);
    const v3 = rating === undefined || Number(rating["weighted_observations"]) <= 0 ? candidate.scoreV1 : clamp(candidate.scoreV1 * (1 - Math.min(0.2, Number(rating["weighted_observations"]) / 25)) + Number(rating["score_v3"]) * Math.min(0.2, Number(rating["weighted_observations"]) / 25));
    return [{ id, scope: "project" as const, candidate, scoreV1: candidate.scoreV1, scoreV3: v3, rating }];
  });
  const global = storedGlobalCandidates(store.db, { ...input, task, project }, rootKey, signals);
  for (const candidate of global) materialized.push({ id: candidate.storedId, scope: "global" as const, candidate, scoreV1: candidate.scoreV1, scoreV3: candidate.scoreV1, rating: undefined });
  // Precedent ids include the root identity for isolation. That identity is
  // intentionally different for independent temporary checkouts, so it must
  // never decide the order of equal-scoring candidates. Use source metadata
  // first and keep the id only as a final tie-break for duplicate global rows.
  const stableCandidateKey = (item: typeof materialized[number]): string => [
    item.candidate.path.toLowerCase(),
    item.candidate.path,
    item.candidate.symbol?.toLowerCase() ?? "",
    item.candidate.symbol ?? "",
    String(item.candidate.lineStart),
    String(item.candidate.lineEnd),
    item.candidate.sourceHash,
  ].join("\u0000");
  materialized.sort((a, b) =>
    (a.scope === b.scope ? 0 : a.scope === "project" ? -1 : 1)
    || b.scoreV3 - a.scoreV3
    || (stableCandidateKey(a) < stableCandidateKey(b) ? -1 : stableCandidateKey(a) > stableCandidateKey(b) ? 1 : 0)
    || a.id.localeCompare(b.id),
  );
  const selected = materialized.filter((item) => item.scoreV3 >= MIN_MATCH_SCORE).slice(0, limit);
  let errorContext: unknown[] = [];
  if (input.db !== undefined) {
    try {
      const result = searchErrorMemory(input.db, { query: [task, ...(input.relatedErrors ?? [])].join(" "), project, scope: "both", limit: 3, now: input.now ?? new Date() });
      errorContext = extractArray(result["hits"] ?? result["results"]);
    } catch { errorContext = []; }
  }
  const invariantIds = [...new Set(selected.flatMap((item) => item.candidate.invariants.map((value) => String(value.id))))];
  return {
    operation: "search", status: selected.length === 0 ? "NO_MATCH" : "OK", project, root_key: rootKey,
    limits: { requested: limit, returned: selected.length, maximum: MAX_RESULT_LIMIT },
    codebase_map_matches: rows.slice(0, 3).map((item) => {
      const row = extractObject(item);
      return {
        type: row["type"], path: row["path"], name: row["name"] ?? null,
        symbol_kind: row["symbol_kind"] ?? null, line_start: row["line_start"] ?? null,
        line_end: row["line_end"] ?? null, evidence: row["evidence"],
        match_basis: row["match_basis"], related_tests: row["related_tests"] ?? [],
      };
    }),
    candidates: selected.map((item) => ({
      id: item.id, scope: item.scope, title: item.candidate.symbol ?? item.candidate.path, score: Number(item.scoreV3.toFixed(6)), score_v1: Number(item.scoreV1.toFixed(6)), score_v3: Number(item.scoreV3.toFixed(6)),
      source: { path: item.candidate.path, line_start: item.candidate.lineStart, line_end: item.candidate.lineEnd, symbol: item.candidate.symbol, symbol_kind: item.candidate.symbolKind },
      matched_features: item.candidate.reasons, why: item.candidate.reasons.map((reason) => String(reason.feature)), related_tests: item.candidate.relatedTests, invariants: item.candidate.invariants, applicability: { language: item.candidate.language, framework: item.candidate.framework, change_type: item.candidate.changeType }, freshness: item.candidate.freshness, historical: item.rating === undefined ? { observations: 0, status: "NO_STATISTICS" } : { observations: Number(item.rating["observation_count"]), score_v3: Number(item.rating["score_v3"]), formula_version: item.rating["formula_version"] }, excerpt: responseSnippet(item.candidate.snippet), limitations: ["Structural and lexical evidence does not prove semantic equivalence or runtime execution."],
    })),
    ...(selected.length === 0 ? { no_match: { criteria: ["task terms", input.path === undefined ? "no exact path" : "path", input.symbol === undefined ? "no exact symbol" : "symbol"], reason: "No current Codebase Map candidate reached the deterministic relevance threshold." } } : {}),
    error_memory: errorContext, authoritative_invariants: currentInvariantContext(invariantIds), freshness_check: freshness, limitations: ["V1 is deterministic and uses Codebase Map metadata; it never calls an LLM or mutates source files.", "Global candidates are lower-confidence transfer references until their source is checked in the target project."],
  };
}

function getExperienceImpl(input: ExperienceGetInput, store: ExperienceStore): Record<string, unknown> {
  const id = asString(input.id, "id", 100, true) as string;
  const project = input.project === undefined ? undefined : asString(input.project, "project", 200, true) as string;
  if (id.startsWith("rec_")) {
    const recommendation = store.db.prepare("SELECT * FROM experience_recommendations WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (recommendation === undefined) throw new ExperienceError("EXPERIENCE_NOT_FOUND", `no recommendation ${id} exists`, { id });
    const precedent = loadPrecedent(store.db, String(recommendation["precedent_id"]));
    if (project === undefined) throw new ExperienceError("EXPERIENCE_PROJECT_REQUIRED", "project is required to read a project-scoped recommendation", { id });
    if (String(recommendation["project"]) !== project) {
      throw new ExperienceError("EXPERIENCE_SCOPE_MISMATCH", "the recommendation is not in the requested project scope", { recommendation_id: id, project });
    }
    assertPrecedentScope(precedent, String(recommendation["precedent_id"]), project, input.root);
    let freshness: "current" | "stale" | "unverified" = "unverified";
    if (input.root !== undefined) {
      try { freshness = currentSourceState(input.root, precedent, input.mapCacheDir).freshness; }
      catch (error) {
        if (error instanceof ExperienceError && error.code === "STALE_SOURCE") freshness = "stale";
        else throw error;
      }
    }
    return { operation: "get", type: "recommendation", recommendation: { id, precedent_id: recommendation["precedent_id"], project: recommendation["project"], status: recommendation["status"], task_hash: recommendation["task_hash"], task_preview: recommendation["task_preview"], score_v1: recommendation["score_v1"], score_v3: recommendation["score_v3"], factors: parseJson(recommendation["factors_json"], []) }, precedent: rowToPrecedent(precedent), freshness };
  }
  const row = loadPrecedent(store.db, id);
  assertPrecedentScope(row, id, project, input.root);
  const payload: Record<string, unknown> = { operation: "get", type: "precedent", precedent: rowToPrecedent(row) };
  const rating = project === undefined ? undefined : ratingRow(store.db, id, project);
  if (rating !== undefined) payload["rating"] = rating;
  if (input.root !== undefined) {
    try {
      const current = currentSourceState(input.root, row, input.mapCacheDir);
      payload["freshness"] = current.freshness;
      payload["excerpt"] = responseSnippet(current.snippet);
    } catch (error) {
      if (error instanceof ExperienceError && error.code === "STALE_SOURCE") payload["freshness"] = "stale";
      else throw error;
    }
  } else payload["freshness"] = "unverified";
  return payload;
}

function validatePatchTarget(root: string, row: Record<string, unknown>, targetPath: string, targetSymbol: string, mapCacheDir?: string): { source: string; symbol: Record<string, unknown> } {
  const file = getCodebaseFile(root, targetPath, { limit: 20, cacheDir: mapCacheDir });
  const details = extractObject(file["file"]);
  const symbol = extractArray(details["symbols"]).find((item) => String(item["name"]) === targetSymbol);
  if (symbol === undefined) throw new ExperienceError("NO_SAFE_TEMPLATE", `target symbol ${targetSymbol} was not confirmed by Codebase Map`, { target_path: targetPath, target_symbol: targetSymbol });
  const source = readSource(root, targetPath).text;
  return { source, symbol };
}

function unifiedReplacement(path: string, targetStart: number, targetEnd: number, before: string, after: string): string {
  const oldLines = before.split(/\r?\n/).length;
  const newLines = after.split(/\r?\n/).length;
  return `--- a/${path}\n+++ b/${path}\n@@ -${targetStart},${oldLines} +${targetStart},${newLines} @@\n${before.split(/\r?\n/).map((line) => `-${line}`).join("\n")}\n${after.split(/\r?\n/).map((line) => `+${line}`).join("\n")}\n`;
}

function preparePatchDiff(diff: string): { diff: string } | { issue: string } {
  const redacted = redactCredentials(diff);
  if (redacted !== diff) {
    return { issue: "The proposed diff contains credential-like content; no patch was generated because redaction would make its before/after hashes inconsistent." };
  }
  const characters = Array.from(redacted).length;
  if (characters > MAX_PATCH_DIFF_CHARS) {
    return { issue: `The proposed diff is ${characters} characters; the maximum safe patch size is ${MAX_PATCH_DIFF_CHARS}.` };
  }
  return { diff: redacted };
}

function declaredSlotNames(text: string): string[] {
  return [...text.matchAll(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g)].map((match) => match[1]!).filter((name, index, all) => all.indexOf(name) === index);
}

function applyDeclaredSlots(text: string, values: Record<string, string> | undefined): { text: string; slots: string[]; issue?: string } {
  const slots = declaredSlotNames(text);
  const supplied = Object.keys(values ?? {});
  const unknown = supplied.filter((name) => !slots.includes(name));
  const missing = slots.filter((name) => values?.[name] === undefined);
  if (unknown.length > 0) return { text, slots, issue: `Unknown slot values: ${unknown.join(", ")}.` };
  if (missing.length > 0) return { text, slots, issue: `Missing slot values: ${missing.join(", ")}.` };
  if (slots.length === 0 && supplied.length > 0) return { text, slots, issue: `The precedent declares no slots; supplied values are not applicable: ${supplied.join(", ")}.` };
  let result = text;
  for (const name of slots) result = result.replaceAll(`{{${name}}}`, values?.[name] ?? `{{${name}}}`);
  return { text: result, slots };
}

function prepareExperienceImpl(input: ExperiencePrepareInput, store: ExperienceStore): Record<string, unknown> {
  const id = asString(input.id, "id", 100, true) as string;
  const project = asString(input.project, "project", 200, true) as string;
  const row = loadPrecedent(store.db, id);
  const root = resolveCodebaseMapRoot(input.root);
  if (String(row["scope"]) !== "project") throw new ExperienceError("EXPERIENCE_SCOPE_MISMATCH", "only project-scoped precedents can be prepared", { precedent_id: id, project });
  assertPrecedentScope(row, id, project, root);
  const current = currentSourceState(root, row, input.mapCacheDir);
  let slotValues: Record<string, string> | undefined;
  if (input.slotValues !== undefined) {
    if (typeof input.slotValues !== "object" || input.slotValues === null || Array.isArray(input.slotValues)) {
      throw new ExperienceError("EXPERIENCE_FIELD_INVALID", "slot_values must be an object of strings", { field: "slot_values" });
    }
    slotValues = {};
    for (const [name, value] of Object.entries(input.slotValues)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) throw new ExperienceError("EXPERIENCE_FIELD_INVALID", `slot_values contains an invalid slot name: ${name}`, { field: "slot_values" });
      slotValues[name] = asString(value, `slot_values.${name}`, MAX_FIELD_CHARS, true) as string;
    }
  }
  const targetPath = asString(input.targetPath, "target_path", 300);
  const targetSymbol = asString(input.targetSymbol, "target_symbol", 200);
  if (targetPath === null || targetSymbol === null) {
    return { operation: "prepare", status: "NO_SAFE_TEMPLATE", precedent_id: id, reason: "A target_path and target_symbol are required for a structured replacement; no patch was generated.", source: { path: row["source_path"], symbol: row["symbol"], excerpt: responseSnippet(current.snippet) }, manual_adaptations: ["Choose the exact target declaration", "Confirm imports and local dependencies", "Add or adapt tests before applying any code"] };
  }
  const target = validatePatchTarget(root, row, targetPath, targetSymbol, input.mapCacheDir);
  const sourceSymbol = current.symbol;
  const sameKind = sourceSymbol === null || String(sourceSymbol["kind"]) === String(target.symbol["kind"]);
  const sameName = String(row["symbol"] ?? "") === targetSymbol;
  const sourceFile = getCodebaseFile(root, String(row["source_path"]), { limit: 20, cacheDir: input.mapCacheDir });
  const targetFile = getCodebaseFile(root, targetPath, { limit: 20, cacheDir: input.mapCacheDir });
  const sourceImports = new Set(extractArray(extractObject(sourceFile["file"])["imports"]).map((item) => String(item["specifier"])));
  const targetImports = new Set(extractArray(extractObject(targetFile["file"])["imports"]).map((item) => String(item["specifier"])));
  const missingImports = [...sourceImports].filter((item) => !targetImports.has(item));
  const slotResult = applyDeclaredSlots(current.snippet, slotValues);
  if (slotResult.issue !== undefined) {
    return { operation: "prepare", status: "NO_SAFE_TEMPLATE", precedent_id: id, reason: slotResult.issue, source: { path: row["source_path"], symbol: row["symbol"], excerpt: responseSnippet(current.snippet) }, target: { path: targetPath, symbol: targetSymbol, kind: target.symbol["kind"] }, manual_adaptations: ["Supply only the declared {{slot}} values", "Review semantics and local dependencies", "Run the target tests after any manual adaptation"] };
  }
  const targetSnippet = linesOf(target.source, Number(target.symbol["line_start"]), Number(target.symbol["line_end"]));
  const manual: string[] = [];
  if (!sameKind) manual.push(`Target kind ${String(target.symbol["kind"])} differs from precedent kind ${String(sourceSymbol?.["kind"] ?? row["symbol_kind"])}.`);
  if (!sameName) manual.push(`Target symbol ${targetSymbol} differs from precedent symbol ${String(row["symbol"] ?? "(file)")}; rename/adapt identifiers manually.`);
  if (missingImports.length > 0) manual.push(`Add or replace imports before applying: ${missingImports.join(", ")}.`);
  const safe = sameKind && sameName && missingImports.length === 0;
  if (!safe) {
    return { operation: "prepare", status: "NO_SAFE_TEMPLATE", precedent_id: id, reason: "The structural checks did not prove a safe replacement; no patch was generated.", source: { path: row["source_path"], symbol: row["symbol"], excerpt: responseSnippet(current.snippet) }, target: { path: targetPath, symbol: targetSymbol, kind: target.symbol["kind"] }, manual_adaptations: [...manual, "Review the precedent source and target semantics", "Run the target tests after any manual adaptation"] };
  }
  assertStorageCapacity(store.db, "experience_recommendations");
  const patchResult = preparePatchDiff(unifiedReplacement(targetPath, Number(target.symbol["line_start"]), Number(target.symbol["line_end"]), targetSnippet, slotResult.text));
  if ("issue" in patchResult) {
    return { operation: "prepare", status: "NO_SAFE_TEMPLATE", precedent_id: id, reason: patchResult.issue, source: { path: row["source_path"], symbol: row["symbol"], excerpt: responseSnippet(current.snippet) }, target: { path: targetPath, symbol: targetSymbol, kind: target.symbol["kind"] }, manual_adaptations: ["Reduce the replacement to a bounded declaration", "Review the redacted source context manually", "Run the target tests after any manual adaptation"] };
  }
  const diff = patchResult.diff;
  const recommendation = recommendationId();
  const task = asString(input.task, "task", MAX_TASK_CHARS) ?? "";
  const now = nowIso(input.now);
  const score = 0.5;
  store.db.prepare(`INSERT INTO experience_recommendations(id,precedent_id,project,root_key,task_hash,task_preview,status,source_hash,score_v1,score_v3,factors_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    recommendation, id, project, rootIdentity(root), sha256Hex(task), task.slice(0, 300), "PREPARED", String(row["source_hash"]), score, score, json([{ feature: "same_symbol_kind", contribution: 1 }, { feature: "imports_subset", contribution: 1 }]), now, now,
  );
  return { operation: "prepare", status: "READY_FOR_REVIEW", recommendation_id: recommendation, precedent_id: id, source: { path: row["source_path"], symbol: row["symbol"], line_start: row["line_start"], line_end: row["line_end"], source_hash: current.hash }, target: { path: targetPath, symbol: targetSymbol, line_start: target.symbol["line_start"], line_end: target.symbol["line_end"], before_hash: sourceHash(target.source) }, patch: { format: "unified", diff, applies_to: targetPath, automatic_application: false, after_hash: sourceHash(target.source.replace(targetSnippet, slotResult.text)) }, slots: slotResult.slots, manual_adaptations: ["Review semantics and local dependencies", "Run related tests before committing"], invariants: parseJson(row["invariant_refs_json"], []), limitations: ["This is a review-only proposal; the engine does not modify files, Git state, or the primary BBDB database.", "A lexical structural match cannot prove runtime equivalence."] };
}

function enumValue(value: unknown, values: readonly string[], field: string): string {
  if (typeof value !== "string" || !values.includes(value)) throw new ExperienceError("EXPERIENCE_FIELD_INVALID", `${field} must be one of ${values.join(", ")}`, { field, allowed: values });
  return value;
}

function recordExperienceFeedbackImpl(input: ExperienceFeedbackInput, store: ExperienceStore): Record<string, unknown> {
  const recommendationIdValue = asString(input.recommendationId, "recommendation_id", 100, true) as string;
  const project = asString(input.project, "project", 200, true) as string;
  const reaction = enumValue(input.reaction, EXPERIENCE_REACTIONS, "reaction") as ExperienceReaction;
  const outcome = enumValue(input.outcome, EXPERIENCE_OUTCOMES, "outcome") as ExperienceOutcome;
  const evidenceLevel = enumValue(input.evidenceLevel, EXPERIENCE_EVIDENCE_LEVELS, "evidence_level") as ExperienceEvidenceLevel;
  const sourceType = enumValue(input.sourceType, EXPERIENCE_SOURCE_TYPES, "source_type") as ExperienceSourceType;
  const recommendation = store.db.prepare("SELECT * FROM experience_recommendations WHERE id=?").get(recommendationIdValue) as Record<string, unknown> | undefined;
  if (recommendation === undefined) throw new ExperienceError("EXPERIENCE_RECOMMENDATION_NOT_FOUND", `no recommendation ${recommendationIdValue} exists`, { recommendation_id: recommendationIdValue });
  if (String(recommendation["project"]) !== project) throw new ExperienceError("EXPERIENCE_SCOPE_MISMATCH", "feedback project does not match the recommendation project", { project, recommendation_project: recommendation["project"] });
  const sourceRef = asString(input.sourceRef, "source_ref", 300);
  const appliedDiffHash = asString(input.appliedDiffHash, "applied_diff_hash", 128);
  const evidenceKind = asString(input.evidenceKind, "evidence_kind", 80);
  const evidence = asString(input.evidence, "evidence", 2000);
  const failureReason = asString(input.failureReason, "failure_reason", 1000);
  const dedupeKey = sha256Hex(canonicalJson({ recommendation_id: recommendationIdValue, project, reaction, outcome, evidenceLevel, sourceType, sourceRef, appliedDiffHash, evidenceKind, evidence, failureReason }));
  const existing = store.db.prepare("SELECT id FROM experience_feedback WHERE dedupe_key=?").get(dedupeKey) as { id?: string } | undefined;
  if (existing !== undefined) return { operation: "feedback", status: "DUPLICATE", deduplicated: true, feedback_id: existing.id, recommendation_id: recommendationIdValue, proof_promoted: false };
  assertStorageCapacity(store.db, "experience_feedback");
  assertStorageCapacity(store.db, "experience_rating_history");
  const feedbackId = `fb_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const now = nowIso(input.now);
  store.db.prepare(`INSERT INTO experience_feedback(id,recommendation_id,precedent_id,project,reaction,outcome,evidence_level,source_type,source_ref,applied_diff_hash,evidence_kind,evidence,failure_reason,dedupe_key,occurred_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    feedbackId, recommendationIdValue, String(recommendation["precedent_id"]), project, reaction, outcome, evidenceLevel, sourceType, sourceRef, appliedDiffHash, evidenceKind, evidence, failureReason, dedupeKey, now,
  );
  const rating = recalculateRating(store.db, String(recommendation["precedent_id"]), project, Number(recommendation["score_v1"]), feedbackId, now);
  return { operation: "feedback", status: "RECORDED", deduplicated: false, feedback_id: feedbackId, recommendation_id: recommendationIdValue, precedent_id: recommendation["precedent_id"], reaction, outcome, evidence: { level: evidenceLevel, source_type: sourceType, source_ref: sourceRef, kind: evidenceKind, proof_promoted: false }, rating, limitations: ["Feedback is provenance-preserving caller input; the engine does not run tests or promote evidence to independent proof."] };
}

function runExperienceSpan<T>(runtime: ObservabilityRuntime | undefined, operation: string, fn: () => T): T {
  const span: SpanHandle | undefined = runtime?.startSpan(`experience.${operation}`, { attributes: { component: "experience", operation } });
  const started = process.hrtime.bigint();
  try {
    const result = fn();
    span?.setAttributes({ result: typeof result === "object" && result !== null && "status" in result ? String((result as Record<string, unknown>).status) : "ok" });
    span?.end("OK");
    runtime?.recordMetric("bbdb.experience.duration_ms", Number(process.hrtime.bigint() - started) / 1_000_000, "histogram", { operation });
    return result;
  } catch (error) {
    span?.recordError(error, error instanceof Error ? error.name : "EXPERIENCE_ERROR");
    span?.end("ERROR");
    runtime?.recordMetric("bbdb.experience.errors", 1, "counter", { operation });
    throw error;
  }
}

export function searchExperience(input: ExperienceSearchInput, store: ExperienceStore): Record<string, unknown> {
  return runExperienceSpan(input.observability, "search", () => searchExperienceImpl(input, store));
}

export function getExperience(input: ExperienceGetInput, store: ExperienceStore): Record<string, unknown> {
  return runExperienceSpan(input.observability, "get", () => getExperienceImpl(input, store));
}

export function prepareExperience(input: ExperiencePrepareInput, store: ExperienceStore): Record<string, unknown> {
  return runExperienceSpan(input.observability, "prepare", () => prepareExperienceImpl(input, store));
}

export function recordExperienceFeedback(input: ExperienceFeedbackInput, store: ExperienceStore): Record<string, unknown> {
  return runExperienceSpan(input.observability, "feedback", () => recordExperienceFeedbackImpl(input, store));
}

export function getExperienceStats(store: ExperienceStore): Record<string, unknown> {
  const count = (table: string): number => Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  const scopes = store.db.prepare("SELECT scope,COUNT(*) AS n FROM experience_precedents GROUP BY scope ORDER BY scope").all() as Array<{ scope: string; n: number }>;
  const feedback = store.db.prepare("SELECT outcome,COUNT(*) AS n FROM experience_feedback GROUP BY outcome ORDER BY outcome").all() as Array<{ outcome: string; n: number }>;
  const primary = store.storage === "primary";
  return { operation: "stats", schema_version: EXPERIENCE_SCHEMA_VERSION, formula_version: EXPERIENCE_FORMULA_VERSION, storage: primary ? "primary_sqlite" : "separate_sqlite", precedents: count("experience_precedents"), recommendations: count("experience_recommendations"), feedback: count("experience_feedback"), ratings: count("experience_ratings"), scopes: Object.fromEntries(scopes.map((row) => [row.scope, Number(row.n)])), outcomes: Object.fromEntries(feedback.map((row) => [row.outcome, Number(row.n)])), row_limits: EXPERIENCE_ROW_LIMITS, limitations: [primary ? "Counts are stored in the primary BLACKBIRD_DB; they do not measure model tokens or runtime test execution." : "Counts describe this dedicated experience database only; they do not measure model tokens or runtime test execution."] };
}

export function seedGlobalExperiencePrecedent(db: DatabaseSyncType, input: { id?: string; title: string; summary: string; sourcePath: string; symbol?: string; symbolKind?: string; lineStart?: number; lineEnd?: number; sourceHash?: string; language?: string; framework?: string; changeType?: string; relatedTests?: unknown[]; invariantRefs?: string[]; constraints?: unknown[]; now?: Date }): string {
  const id = input.id ?? `exp_${sha256Hex(canonicalJson(input)).slice(0, 24)}`;
  const now = nowIso(input.now);
  const existing = db.prepare("SELECT scope,project FROM experience_precedents WHERE id=?").get(id) as { scope?: unknown; project?: unknown } | undefined;
  if (existing === undefined) assertStorageCapacity(db, "experience_precedents");
  else if (String(existing.scope) !== "global" || String(existing.project) !== EXPERIENCE_GLOBAL_PROJECT) {
    throw new ExperienceError("EXPERIENCE_ID_CONFLICT", "the global precedent id is already owned by a project-scoped record", { id, scope: existing.scope, project: existing.project });
  }
  db.prepare(`INSERT INTO experience_precedents(id,scope,project,root_key,title,summary,source_path,symbol,symbol_kind,line_start,line_end,source_hash,analyzer_version,language,framework,change_type,tags_json,related_tests_json,invariant_refs_json,constraints_json,active,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,summary=excluded.summary,source_path=excluded.source_path,symbol=excluded.symbol,symbol_kind=excluded.symbol_kind,line_start=excluded.line_start,line_end=excluded.line_end,source_hash=excluded.source_hash,language=excluded.language,framework=excluded.framework,change_type=excluded.change_type,related_tests_json=excluded.related_tests_json,invariant_refs_json=excluded.invariant_refs_json,constraints_json=excluded.constraints_json,active=1,updated_at=excluded.updated_at`).run(
    id, "global", EXPERIENCE_GLOBAL_PROJECT, null, input.title, input.summary, input.sourcePath, input.symbol ?? null, input.symbolKind ?? "function", input.lineStart ?? 1, input.lineEnd ?? 1, input.sourceHash ?? "", CODEBASE_MAP_ANALYZER_VERSION, input.language ?? "typescript/javascript", input.framework ?? "", input.changeType ?? "transferable", json([]), json(input.relatedTests ?? []), json(input.invariantRefs ?? []), json(input.constraints ?? []), now, now,
  );
  return id;
}
