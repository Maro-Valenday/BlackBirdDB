/**
 * Local, derived source map for explicitly selected JavaScript/TypeScript
 * repositories. The index stores names and verified file relationships, never
 * source bodies. Refresh is the only operation that writes, and commits a
 * complete workspace scan in one SQLite transaction.
 */
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BlackBirdError } from "./store.ts";
import { redactCredentials } from "./telemetry.ts";
import { languageAdapterForPath, parseLanguageSource } from "./language-adapters.ts";

export const CODEBASE_MAP_SCHEMA_VERSION = 4;
export const CODEBASE_MAP_ANALYZER_VERSION = "2.1.0";
export const CODEBASE_MAP_ENV_ROOT = "BBDB_CODEBASE_ROOT";
export const CODEBASE_MAP_ENV_DIR = "BBDB_CODEBASE_MAP_DIR";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".py", ".rs", ".go"]);
const CONFIG_NAMES = new Set(["package.json", "tsconfig.json", "jsconfig.json"]);
const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", ".idea", ".vscode", "node_modules", "vendor",
  "dist", "build", "out", "coverage", ".next", ".nuxt", ".output", ".turbo",
  ".cache", ".parcel-cache", "bin", "obj", "target", "tmp", "temp", ".tmp",
  "data", "__pycache__", ".pytest_cache", ".venv", "venv", "secrets",
]);
const SECRET_FILE_NAMES = new Set([".npmrc", ".pypirc", "id_rsa", "id_ed25519"]);
const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".crt", ".cer"]);
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1_048_576;
const MAX_TOTAL_BYTES = 268_435_456;
const MAX_DEPTH = 32;
const MAX_TEST_RELATION_EDGES = 10_000;
const MAX_QUERY_LENGTH = 300;
const MAX_RESULT_LIMIT = 20;
const DEFAULT_RESULT_LIMIT = 8;
const MAX_IMPACT_DEPTH = 8;
const DEFAULT_IMPACT_DEPTH = 3;
const MAX_IMPACT_RESULTS = 100;
const DEFAULT_IMPACT_RESULTS = 30;
const MAX_DOC_LOOKBACK_CHARS = 4_096;
const MAX_DOC_TERMS = 64;
const CACHE_INIT_RETRIES = 20;
const CACHE_INIT_RETRY_MS = 50;

function waitForCacheRetry(): void {
  // Refresh is synchronous by design. Atomics.wait gives the bounded retry a
  // short sleep without creating an untracked timer or another worker.
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, CACHE_INIT_RETRY_MS);
}

export class CodebaseMapError extends BlackBirdError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = "CodebaseMapError";
  }
}

type FileCategory = "source" | "test" | "config";
type EdgeType = "imports" | "reexports" | "imports_symbol" | "reexports_symbol" | "test_for" | "script_entry" | "calls" | "extends" | "implements";
type Confidence = "static" | "config" | "heuristic";
type CallResolution = "confirmed" | "candidate" | "unresolved";
interface Config { root: string; rootKey: string; cacheDir: string; indexPath: string }
interface SymbolInfo {
  id: string; name: string; kind: string; lineStart: number; lineEnd: number;
  exported: boolean; parentId: string | null; searchTerms: string;
  signature: string | null; qualifiedName: string | null; contentFingerprint: string | null;
  parserVersion: string | null; relations: Array<{ type: "extends" | "implements"; targetName: string; evidence: string }>;
}
interface ImportInfo { specifier: string; relation: "imports" | "reexports" }
interface ImportBindingInfo {
  id: string; specifier: string; relation: "imports" | "reexports";
  importedName: string; localName: string; line: number;
}
interface CallSiteInfo {
  id: string;
  sourcePath: string;
  callerId: string | null;
  calleeName: string;
  qualifier: string | null;
  line: number;
  language: string;
  evidence: string;
  confidence: Confidence;
}
interface ScriptInfo { name: string; target: string }
interface ParsedFile {
  symbols: SymbolInfo[]; imports: ImportInfo[]; importBindings: ImportBindingInfo[];
  calls: CallSiteInfo[]; scripts: ScriptInfo[]; parseStatus: "ok" | "partial";
}
interface FileInfo {
  path: string; category: FileCategory; extension: string; byteSize: number;
  mtimeMs: number; contentHash: string; parsed: ParsedFile | null;
}
interface Token { value: string; kind: "identifier" | "string" | "template" | "punct"; start: number; line: number }

/**
 * Bounded, read-only traversal options for the existing map_edges graph.
 * The cache remains owned by Codebase Map; this helper never creates a second
 * index and never writes to the selected project.
 */
export interface CodebaseMapExpansionOptions {
  cacheDir?: string;
  seed_paths?: readonly string[];
  seed_symbols?: readonly (string | { id?: string; path?: string; name?: string })[];
  max_depth?: number;
  max_nodes?: number;
  edge_types?: readonly string[];
  directions?: readonly ("outgoing" | "incoming")[];
  freshness?: string;
}

export interface CodebaseMapExpansionResult {
  operation: "graph_expansion";
  index: Record<string, unknown>;
  freshness: string;
  seeds: Array<Record<string, unknown>>;
  nodes: Array<Record<string, unknown>>;
  limits: Record<string, unknown>;
  warnings: string[];
}

export interface CodebaseImpactOptions {
  cacheDir?: string;
  mode?: "direct" | "impact";
  max_depth?: number;
  max_results?: number;
  include_candidates?: boolean;
  edge_types?: readonly string[];
  verify_freshness?: boolean;
}

export interface CodebaseImpactResult {
  operation: "impact";
  index: Record<string, unknown>;
  target: Record<string, unknown>;
  analyses: Array<Record<string, unknown>>;
  limits: Record<string, unknown>;
  warnings: string[];
  limitations: string[];
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalRoot(root: string): string {
  if (typeof root !== "string" || root.trim() === "") {
    throw new CodebaseMapError("CODEBASE_ROOT_REQUIRED", "codebase_map requires an explicit root or BBDB_CODEBASE_ROOT");
  }
  try {
    const canonical = realpathSync.native(resolve(root.trim()));
    if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
    return canonical;
  } catch {
    throw new CodebaseMapError("CODEBASE_ROOT_INVALID", "the configured codebase root is not an accessible directory");
  }
}

function pathKey(path: string): string {
  const value = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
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
  let resolvedAncestor: string;
  try {
    const stat = lstatSync(ancestor);
    if (stat.isSymbolicLink()) {
      throw new CodebaseMapError("CODEBASE_CACHE_LINK_INVALID", "the configured codebase cache path must not contain symbolic links");
    }
    if (!stat.isDirectory()) {
      throw new CodebaseMapError("CODEBASE_CACHE_INVALID", "the configured codebase cache path must have a directory ancestor");
    }
    resolvedAncestor = realpathSync.native(ancestor);
  } catch (error) {
    if (error instanceof CodebaseMapError) throw error;
    throw new CodebaseMapError("CODEBASE_CACHE_INVALID", "the configured codebase cache directory has no accessible parent");
  }
  let candidate = ancestor;
  for (const segment of suffix) {
    candidate = join(candidate, segment);
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        throw new CodebaseMapError("CODEBASE_CACHE_LINK_INVALID", "the configured codebase cache path must not contain symbolic links");
      }
      if (!stat.isDirectory()) {
        throw new CodebaseMapError("CODEBASE_CACHE_INVALID", "the configured codebase cache path must contain only directories");
      }
    } catch (error) {
      if (error instanceof CodebaseMapError) throw error;
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") break;
      throw new CodebaseMapError("CODEBASE_CACHE_INVALID", "the configured codebase cache directory has no accessible parent");
    }
  }
  return resolve(resolvedAncestor, ...suffix);
}

function configFor(root: string, cacheDir?: string): Config {
  const canonical = canonicalRoot(root);
  const configured = cacheDir ?? process.env[CODEBASE_MAP_ENV_DIR];
  const base = process.env.LOCALAPPDATA ?? process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  const requestedDirectory = resolve(configured && configured.trim() ? configured : join(base, "blackbird-db-cluster", "codebase-map"));
  if (existsSync(requestedDirectory) && !statSync(requestedDirectory).isDirectory()) {
    throw new CodebaseMapError("CODEBASE_CACHE_INVALID", "the configured codebase cache path must be a directory");
  }
  const directory = realProspectivePath(requestedDirectory);
  if (isWithin(canonical, directory)) {
    throw new CodebaseMapError("CODEBASE_CACHE_IN_PROJECT", "the codebase map cache must be outside the indexed project");
  }
  const rootKey = digest(pathKey(canonical));
  const indexPath = join(directory, rootKey + ".sqlite");
  for (const candidate of [indexPath, indexPath + "-wal", indexPath + "-shm", indexPath + "-journal"]) {
    let candidateStat;
    try {
      candidateStat = lstatSync(candidate);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") continue;
      throw new CodebaseMapError("CODEBASE_CACHE_LINK_INVALID", "the codebase map index and sidecars must be regular local files");
    }
    let resolvedCandidate: string;
    try { resolvedCandidate = realpathSync.native(candidate); }
    catch {
      throw new CodebaseMapError("CODEBASE_CACHE_LINK_INVALID", "the codebase map index and sidecars must be regular local files");
    }
    if (isWithin(canonical, resolvedCandidate)) {
      throw new CodebaseMapError("CODEBASE_CACHE_IN_PROJECT", "the codebase map cache and sidecars must be outside the indexed project");
    }
    if (candidateStat.isSymbolicLink() || !candidateStat.isFile()) {
      throw new CodebaseMapError("CODEBASE_CACHE_LINK_INVALID", "the codebase map index and sidecars must be regular local files");
    }
  }
  return { root: canonical, rootKey, cacheDir: directory, indexPath };
}

function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM map_meta WHERE key = ?").get(key) as { value?: unknown } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

/**
 * Symbol continuity is derived cache provenance.  It deliberately has no
 * foreign keys because the previous snapshot's symbol rows may already have
 * been removed during reconciliation.
 */
function ensureHistorySchema(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS map_symbol_history (" +
      "previous_id TEXT NOT NULL, current_id TEXT NOT NULL, previous_path TEXT NOT NULL, current_path TEXT NOT NULL," +
      "previous_name TEXT NOT NULL, current_name TEXT NOT NULL, kind TEXT NOT NULL, continuity TEXT NOT NULL," +
      "confidence TEXT NOT NULL, evidence TEXT NOT NULL, source_revision TEXT NOT NULL," +
      "PRIMARY KEY(previous_id,current_id,continuity)" +
    ");" +
    "CREATE INDEX IF NOT EXISTS map_symbol_history_current ON map_symbol_history(current_id);" +
    "CREATE INDEX IF NOT EXISTS map_symbol_history_previous ON map_symbol_history(previous_id);",
  );
}

function createSchema(db: DatabaseSync, config: Config): void {
  db.exec("PRAGMA foreign_keys = ON");
  // Set the bounded lock wait before the first schema transaction. This also
  // covers two processes racing to initialize a fresh derived cache.
  db.exec("PRAGMA busy_timeout=5000");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE map_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      "CREATE TABLE map_files (path TEXT PRIMARY KEY, category TEXT NOT NULL, extension TEXT NOT NULL, byte_size INTEGER NOT NULL, mtime_ms REAL NOT NULL, content_hash TEXT NOT NULL, parse_status TEXT NOT NULL);" +
      "CREATE TABLE map_symbols (id TEXT PRIMARY KEY, path TEXT NOT NULL REFERENCES map_files(path) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, exported INTEGER NOT NULL, parent_id TEXT, signature TEXT, qualified_name TEXT, content_fingerprint TEXT, parser_version TEXT);" +
      "CREATE INDEX map_symbols_name ON map_symbols(name COLLATE NOCASE);" +
      "CREATE INDEX map_symbols_path ON map_symbols(path);" +
      "CREATE TABLE map_symbol_relations (source_id TEXT NOT NULL REFERENCES map_symbols(id) ON DELETE CASCADE, target_name TEXT NOT NULL, type TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(source_id,target_name,type));" +
      "CREATE TABLE map_symbol_history (previous_id TEXT NOT NULL, current_id TEXT NOT NULL, previous_path TEXT NOT NULL, current_path TEXT NOT NULL, previous_name TEXT NOT NULL, current_name TEXT NOT NULL, kind TEXT NOT NULL, continuity TEXT NOT NULL, confidence TEXT NOT NULL, evidence TEXT NOT NULL, source_revision TEXT NOT NULL, PRIMARY KEY(previous_id,current_id,continuity));" +
      "CREATE INDEX map_symbol_history_current ON map_symbol_history(current_id);" +
      "CREATE INDEX map_symbol_history_previous ON map_symbol_history(previous_id);" +
      "CREATE TABLE map_imports (source_path TEXT NOT NULL REFERENCES map_files(path) ON DELETE CASCADE, specifier TEXT NOT NULL, relation TEXT NOT NULL, PRIMARY KEY(source_path, specifier, relation));" +
      "CREATE TABLE map_import_bindings (id TEXT PRIMARY KEY, source_path TEXT NOT NULL REFERENCES map_files(path) ON DELETE CASCADE, specifier TEXT NOT NULL, relation TEXT NOT NULL, imported_name TEXT NOT NULL, local_name TEXT NOT NULL, line INTEGER NOT NULL);" +
      "CREATE INDEX map_import_bindings_source ON map_import_bindings(source_path,line);" +
      "CREATE TABLE map_scripts (package_path TEXT NOT NULL REFERENCES map_files(path) ON DELETE CASCADE, name TEXT NOT NULL, target_specifier TEXT NOT NULL, PRIMARY KEY(package_path, name, target_specifier));" +
      "CREATE TABLE map_edges (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, type TEXT NOT NULL, evidence TEXT NOT NULL, confidence TEXT NOT NULL);" +
      "CREATE INDEX map_edges_source ON map_edges(source_id, type);" +
      "CREATE INDEX map_edges_target ON map_edges(target_id, type);" +
      "CREATE TABLE map_calls (id TEXT PRIMARY KEY, source_path TEXT NOT NULL, source_id TEXT NOT NULL, callee_name TEXT NOT NULL, qualifier TEXT, call_line INTEGER NOT NULL, language TEXT NOT NULL, target_id TEXT, resolution TEXT NOT NULL, evidence TEXT NOT NULL, confidence TEXT NOT NULL, analyzer_version TEXT NOT NULL);" +
      "CREATE INDEX map_calls_source ON map_calls(source_id, call_line);" +
      "CREATE INDEX map_calls_target ON map_calls(target_id, resolution);" +
      "CREATE INDEX map_calls_name ON map_calls(callee_name, resolution);" +
      "CREATE VIRTUAL TABLE map_search USING fts5(entity_id UNINDEXED, entity_type UNINDEXED, path UNINDEXED, label UNINDEXED, content, tokenize='unicode61');" +
      "INSERT INTO map_meta(key,value) VALUES" +
      "('schema_version','" + CODEBASE_MAP_SCHEMA_VERSION + "')," +
      "('analyzer_version','" + CODEBASE_MAP_ANALYZER_VERSION + "')," +
      "('root_key','" + config.rootKey + "'),('last_refresh_at',''),('complete','false')," +
      "('skipped_too_large','0'),('skipped_binary','0'),('skipped_depth','0'),('parse_partial','0');",
    );
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original failure */ }
    throw error;
  }
}

function removeIndexFiles(path: string): void {
  for (const file of [path, path + "-wal", path + "-shm", path + "-journal"]) {
    try { rmSync(file, { force: true }); }
    catch {
      throw new CodebaseMapError("CODEBASE_INDEX_REBUILD_FAILED", "the derived codebase index could not be cleared; close other BBDB processes and retry");
    }
  }
}

/**
 * Upgrade the previous derived-cache shape in place.  Codebase Map caches are
 * disposable derived data, so this additive upgrade is deliberately limited
 * to schema 3 and runs before the normal refresh transaction.  The old
 * analyzer version is retained so the next refresh reparses every file and
 * repopulates metadata and relation rows from source.
 */
function upgradeSchema3Cache(db: DatabaseSync): void {
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = new Set(
      (db.prepare("PRAGMA table_info(map_symbols)").all() as Array<{ name?: unknown }>)
        .map((row) => String(row.name ?? "")),
    );
    for (const [name, definition] of [
      ["signature", "TEXT"],
      ["qualified_name", "TEXT"],
      ["content_fingerprint", "TEXT"],
      ["parser_version", "TEXT"],
    ] as const) {
      if (!columns.has(name)) db.exec(`ALTER TABLE map_symbols ADD COLUMN ${name} ${definition}`);
    }
    db.exec(
      "CREATE TABLE IF NOT EXISTS map_symbol_relations (source_id TEXT NOT NULL, target_name TEXT NOT NULL, type TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(source_id,target_name,type));" +
      "CREATE INDEX IF NOT EXISTS map_symbols_name ON map_symbols(name COLLATE NOCASE);" +
      "CREATE INDEX IF NOT EXISTS map_symbols_path ON map_symbols(path);" +
      "CREATE INDEX IF NOT EXISTS map_symbol_relations_source ON map_symbol_relations(source_id);",
    );
    ensureHistorySchema(db);
    db.prepare("UPDATE map_meta SET value=? WHERE key='schema_version'").run(String(CODEBASE_MAP_SCHEMA_VERSION));
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original migration error */ }
    throw error;
  }
}

function openWritable(config: Config, rebuild: boolean, retry = 0): DatabaseSync {
  mkdirSync(config.cacheDir, { recursive: true });
  if (rebuild && existsSync(config.indexPath)) removeIndexFiles(config.indexPath);
  const existed = existsSync(config.indexPath);
  let db: DatabaseSync;
  try { db = new DatabaseSync(config.indexPath); }
  catch {
    throw new CodebaseMapError("CODEBASE_INDEX_INVALID", "the codebase map index cannot be opened; use refresh with rebuild=true to recreate the derived cache");
  }
  try {
    if (!existed) {
      createSchema(db, config);
      ensureHistorySchema(db);
      return db;
    }
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
    const check = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const schemaVersion = readMeta(db, "schema_version");
    if (check?.["quick_check"] !== "ok" || !["3", String(CODEBASE_MAP_SCHEMA_VERSION)].includes(schemaVersion ?? "") || readMeta(db, "root_key") !== config.rootKey) {
      throw new Error("schema, integrity, or root identity mismatch");
    }
    if (schemaVersion === "3") upgradeSchema3Cache(db);
    ensureHistorySchema(db);
    return db;
  } catch {
    try { db.close(); } catch { /* preserve the original cache-open failure */ }
    // A second process can observe the file between createSchema's BEGIN and
    // COMMIT. Retry that bounded initialization window before classifying the
    // cache as damaged. Genuine corruption still fails closed after the limit.
    if (!rebuild && retry < CACHE_INIT_RETRIES) {
      waitForCacheRetry();
      return openWritable(config, rebuild, retry + 1);
    }
    throw new CodebaseMapError("CODEBASE_INDEX_INVALID", "the codebase map index is damaged or incompatible; use refresh with rebuild=true to recreate the derived cache");
  }
}

function openReadonly(config: Config): DatabaseSync {
  if (!existsSync(config.indexPath)) {
    throw new CodebaseMapError("CODEBASE_INDEX_MISSING", "no codebase map exists for this root; call codebase_map with operation refresh");
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(config.indexPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    const check = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const schemaVersion = readMeta(db, "schema_version");
    if (check?.["quick_check"] !== "ok" || !["3", String(CODEBASE_MAP_SCHEMA_VERSION)].includes(schemaVersion ?? "") || readMeta(db, "root_key") !== config.rootKey) {
      db.close();
      throw new Error("schema or root identity mismatch");
    }
    return db;
  } catch {
    try { db?.close(); } catch { /* preserve the original index error */ }
    throw new CodebaseMapError("CODEBASE_INDEX_INVALID", "the codebase map index cannot be read; call refresh with rebuild=true to recreate the derived cache");
  }
}

function fileCategory(path: string): FileCategory {
  const lower = path.toLowerCase();
  if (/(^|\/)(__tests__|tests?)(\/|$)/.test(lower) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) || /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(lower)) return "test";
  if (CONFIG_NAMES.has(basename(lower)) || /\.config\.[cm]?[jt]sx?$/.test(lower)) return "config";
  return "source";
}

function supportedPath(path: string): boolean {
  const lower = basename(path).toLowerCase();
  return SOURCE_EXTENSIONS.has(extname(lower)) || CONFIG_NAMES.has(lower);
}

function secretPath(path: string): boolean {
  const lower = basename(path).toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || SECRET_FILE_NAMES.has(lower) || SECRET_EXTENSIONS.has(extname(lower));
}

function normalizeRelative(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function lex(source: string): { tokens: Token[]; partial: boolean } {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let partial = false;
  const isStart = (ch: string): boolean => /[A-Za-z_$\u0080-\uFFFF]/.test(ch);
  const isPart = (ch: string): boolean => /[A-Za-z0-9_$\u0080-\uFFFF]/.test(ch);
  const prev = (): Token | undefined => tokens[tokens.length - 1];
  const regexCanStart = (): boolean => {
    const token = prev();
    if (token === undefined) return true;
    if (token.kind === "identifier") return ["return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await"].includes(token.value);
    return "([{:;,=!?&|+-*%^~<>".includes(token.value);
  };
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === "\n") { line += 1; index += 1; continue; }
    if (/\s/.test(ch)) { index += 1; continue; }
    if (ch === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && source[index + 1] === "*") {
      index += 2;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "\n") line += 1;
        if (source[index] === "*" && source[index + 1] === "/") { index += 2; closed = true; break; }
        index += 1;
      }
      if (!closed) partial = true;
      continue;
    }
    if (ch === "/" && regexCanStart()) {
      index += 1;
      let inClass = false;
      let closed = false;
      while (index < source.length) {
        const current = source[index]!;
        if (current === "\\") { index += 2; continue; }
        if (current === "\n") line += 1;
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) {
          index += 1;
          while (index < source.length && /[A-Za-z]/.test(source[index]!)) index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) partial = true;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === String.fromCharCode(96)) {
      const quote = ch;
      const start = index;
      const tokenLine = line;
      index += 1;
      let escaped = false;
      let closed = false;
      let interpolated = false;
      while (index < source.length) {
        const current = source[index]!;
        if (current === "\n") line += 1;
        if (quote === String.fromCharCode(96) && current === "$" && source[index + 1] === "{") interpolated = true;
        if (!escaped && current === quote) { index += 1; closed = true; break; }
        if (!escaped && current === "\\") escaped = true;
        else escaped = false;
        index += 1;
      }
      if (!closed) partial = true;
      tokens.push({ value: source.slice(start, index), kind: quote === String.fromCharCode(96) ? "template" : "string", start, line: tokenLine });
      if (interpolated) tokens[tokens.length - 1]!.kind = "template";
      continue;
    }
    if (isStart(ch)) {
      const start = index;
      const tokenLine = line;
      index += 1;
      while (index < source.length && isPart(source[index]!)) index += 1;
      tokens.push({ value: source.slice(start, index), kind: "identifier", start, line: tokenLine });
      continue;
    }
    tokens.push({ value: ch, kind: "punct", start: index, line });
    index += 1;
  }
  return { tokens, partial };
}

function moduleLiteral(token: Token | undefined): string | null {
  if (token?.kind !== "string" || token.value.length < 2) return null;
  if (token.value[0] === "\"") {
    try { return JSON.parse(token.value) as string; }
    catch { return token.value.slice(1, -1).replace(/\\(["\\])/g, "$1"); }
  }
  return token.value.slice(1, -1).replace(/\\(['"\\])/g, "$1");
}

function matching(tokens: Token[], start: number, open: string, close: string): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]!.value === open) depth += 1;
    else if (tokens[index]!.value === close && --depth === 0) return index;
  }
  return -1;
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (source.charCodeAt(index) === 10) line += 1;
  return line;
}

function declEnd(tokens: Token[], start: number, source: string, kind: string): number {
  const firstLine = tokens[start]!.line;
  if (["function", "class", "interface", "enum", "namespace"].includes(kind)) {
    let from = start + 1;
    if (kind === "function") {
      for (let index = start + 1; index < Math.min(tokens.length, start + 100); index += 1) {
        if (tokens[index]!.value === "(") {
          const close = matching(tokens, index, "(", ")");
          if (close >= 0) { from = close + 1; break; }
        }
      }
    }
    for (let index = from; index < tokens.length; index += 1) {
      if (tokens[index]!.value === "{") {
        const close = matching(tokens, index, "{", "}");
        if (close >= 0) return tokens[close]!.line;
        return tokens[tokens.length - 1]?.line ?? firstLine;
      }
      if (tokens[index]!.value === ";") return tokens[index]!.line;
      if (tokens[index]!.line > firstLine + 50) break;
    }
  }
  let round = 0, square = 0, curly = 0;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value === "(") round += 1;
    else if (token.value === ")") round = Math.max(0, round - 1);
    else if (token.value === "[") square += 1;
    else if (token.value === "]") square = Math.max(0, square - 1);
    else if (token.value === "{") curly += 1;
    else if (token.value === "}") {
      if (curly === 0 && round === 0 && square === 0) return token.line;
      curly = Math.max(0, curly - 1);
    }
    if (token.value === ";" && round === 0 && square === 0 && curly === 0) return token.line;
    if (token.line > firstLine && round === 0 && square === 0 && curly === 0
      && ["const", "let", "var", "function", "class", "interface", "type", "enum", "namespace", "export"].includes(token.value)) return token.line - 1;
  }
  return Math.max(firstLine, lineAt(source, source.length));
}

function exportedBefore(tokens: Token[], index: number): boolean {
  for (let cursor = index - 1; cursor >= Math.max(0, index - 8); cursor -= 1) {
    const value = tokens[cursor]!.value;
    if (value === ";" || value === "}") break;
    if (value === "export") return true;
    if (tokens[cursor]!.line < tokens[index]!.line - 2) break;
  }
  return false;
}

function documentationSearchTerms(source: string, declarationOffset: number): string {
  const start = Math.max(0, declarationOffset - MAX_DOC_LOOKBACK_CHARS);
  let prefix = source.slice(start, declarationOffset);
  prefix = prefix.replace(/(?:\b(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override|accessor)\b\s*)+$/u, "").trimEnd();
  if (!prefix.endsWith("*/")) return "";
  const commentStart = prefix.lastIndexOf("/**");
  if (commentStart < 0) return "";
  const comment = prefix.slice(commentStart + 3, -2);
  if (comment.length > MAX_DOC_LOOKBACK_CHARS || comment.includes("*/")) return "";

  const redacted = redactCredentials(comment).replace(/^\s*\* ?/gm, " ");
  const terms = redacted.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(terms.map((term) => term.toLowerCase()).filter((term) => term.length <= 64))]
    .slice(0, MAX_DOC_TERMS)
    .sort()
    .join(" ");
}

function matchingAngle(tokens: Token[], start: number, end: number): number {
  let depth = 0;
  for (let index = start; index < end; index += 1) {
    if (tokens[index]!.value === "<") depth += 1;
    else if (tokens[index]!.value === ">" && --depth === 0) return index;
  }
  return -1;
}

function methodSignatureAt(tokens: Token[], start: number, end: number): { nameIndex: number; openParams: number } | null {
  const modifiers = new Set(["public", "private", "protected", "static", "async", "override", "abstract", "readonly", "get", "set"]);
  let nameIndex = start;
  while (nameIndex < end && modifiers.has(tokens[nameIndex]!.value)) nameIndex += 1;
  if (tokens[nameIndex]?.kind !== "identifier") return null;

  let cursor = nameIndex + 1;
  if (tokens[cursor]?.value === "?" || tokens[cursor]?.value === "!") cursor += 1;
  if (tokens[cursor]?.value === "<") {
    const close = matchingAngle(tokens, cursor, end);
    if (close < 0) return null;
    cursor = close + 1;
  }
  return tokens[cursor]?.value === "(" ? { nameIndex, openParams: cursor } : null;
}

function methodSignatureEndLine(tokens: Token[], start: number, containerClose: number): number {
  let round = 0, square = 0, curly = 0, angle = 0;
  let previous = tokens[start - 1];
  for (let index = start; index < containerClose; index += 1) {
    const token = tokens[index]!;
    if (round === 0 && square === 0 && curly === 0 && angle === 0) {
      if (token.value === ";" || token.value === ",") return token.line;
      if (token.line > (previous?.line ?? token.line) && methodSignatureAt(tokens, index, containerClose) !== null) {
        return previous?.line ?? token.line;
      }
    }
    if (token.value === "(") round += 1;
    else if (token.value === ")") round = Math.max(0, round - 1);
    else if (token.value === "[") square += 1;
    else if (token.value === "]") square = Math.max(0, square - 1);
    else if (token.value === "{") curly += 1;
    else if (token.value === "}") curly = Math.max(0, curly - 1);
    else if (token.value === "<") angle += 1;
    else if (token.value === ">") angle = Math.max(0, angle - 1);
    previous = token;
  }
  return previous?.line ?? tokens[start - 1]?.line ?? 1;
}

function parseSource(source: string, path: string): ParsedFile {
  const { tokens, partial } = lex(source);
  type Raw = { name: string; kind: string; index: number; nameIndex: number; end: number; exported: boolean; parent: number | null };
  type PendingImportBinding = { specifier: string; relation: "imports" | "reexports"; importedName: string; localName: string; line: number };
  const raw: Raw[] = [];
  const classes: Array<{ symbol: number; open: number; close: number }> = [];
  const signatureContainers: Array<{ symbol: number; open: number; close: number }> = [];
  const imports: ImportInfo[] = [];
  const pendingBindings: PendingImportBinding[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index]!.value;
    if (["function", "class", "interface", "type", "enum", "namespace"].includes(value)) {
      let nameIndex = index + 1;
      if (tokens[nameIndex]?.value === "*") nameIndex += 1;
      const name = tokens[nameIndex]?.kind === "identifier" ? tokens[nameIndex]!.value : null;
      if (name === null) continue;
      if (value === "type" && !["=", "<", "|", "&", "extends"].includes(tokens[nameIndex + 1]?.value ?? "")) continue;
      const symbol = raw.length;
      raw.push({ name, kind: value, index, nameIndex, end: declEnd(tokens, index, source, value), exported: exportedBefore(tokens, index), parent: null });
      if (value === "class") {
        let open = -1;
        for (let cursor = nameIndex + 1; cursor < tokens.length && cursor < nameIndex + 120; cursor += 1) {
          if (tokens[cursor]!.value === "{") { open = cursor; break; }
          if (tokens[cursor]!.value === ";" || tokens[cursor]!.line > tokens[index]!.line + 40) break;
        }
        const close = open < 0 ? -1 : matching(tokens, open, "{", "}");
        if (open >= 0 && close >= 0) classes.push({ symbol, open, close });
      } else if (value === "interface") {
        let open = -1;
        let angle = 0;
        for (let cursor = nameIndex + 1; cursor < tokens.length && cursor < nameIndex + 160; cursor += 1) {
          const current = tokens[cursor]!.value;
          if (current === "<") angle += 1;
          else if (current === ">") angle = Math.max(0, angle - 1);
          else if (current === "{" && angle === 0) { open = cursor; break; }
          if (current === ";" || tokens[cursor]!.line > tokens[index]!.line + 50) break;
        }
        const close = open < 0 ? -1 : matching(tokens, open, "{", "}");
        if (open >= 0 && close >= 0) signatureContainers.push({ symbol, open, close });
      } else if (value === "type") {
        let angle = 0;
        for (let cursor = nameIndex + 1; cursor < tokens.length && cursor < nameIndex + 160; cursor += 1) {
          const current = tokens[cursor]!.value;
          if (current === "<") angle += 1;
          else if (current === ">") angle = Math.max(0, angle - 1);
          else if (current === "=" && angle === 0) {
            const open = tokens[cursor + 1]?.value === "{" ? cursor + 1 : -1;
            const close = open < 0 ? -1 : matching(tokens, open, "{", "}");
            if (open >= 0 && close >= 0) signatureContainers.push({ symbol, open, close });
            break;
          } else if (current === ";" && angle === 0) break;
        }
      }
    } else if (["const", "let", "var"].includes(value) && tokens[index + 1]?.kind === "identifier") {
      raw.push({ name: tokens[index + 1]!.value, kind: "variable", index, nameIndex: index + 1, end: declEnd(tokens, index, source, "variable"), exported: exportedBefore(tokens, index), parent: null });
    }
  }
  for (const item of classes) {
    let depth = 0;
    const emittedMethods = new Set<number>();
    const parent = raw[item.symbol]!;
    for (let index = item.open + 1; index < item.close; index += 1) {
      const token = tokens[index]!;
      if (depth === 0 && token.kind === "identifier") {
        const signature = methodSignatureAt(tokens, index, item.close);
        if (signature !== null && !emittedMethods.has(signature.nameIndex)
          && !["if", "for", "while", "switch", "catch", "with", "function", "new"].includes(tokens[signature.nameIndex]!.value)) {
          const closeParams = matching(tokens, signature.openParams, "(", ")");
          if (closeParams >= 0) {
            let endIndex = closeParams + 1;
            while (endIndex < item.close && tokens[endIndex]!.value !== "{" && tokens[endIndex]!.value !== ";") endIndex += 1;
            const bodyEnd = tokens[endIndex]?.value === "{" ? matching(tokens, endIndex, "{", "}") : endIndex;
            emittedMethods.add(signature.nameIndex);
            raw.push({
              name: tokens[signature.nameIndex]!.value, kind: "method", index: signature.nameIndex, nameIndex: signature.nameIndex,
              end: bodyEnd >= 0 && tokens[bodyEnd] ? tokens[bodyEnd]!.line : token.line,
              exported: parent.exported, parent: item.symbol,
            });
          }
        }
      }
      if (token.value === "{") depth += 1;
      else if (token.value === "}") depth = Math.max(0, depth - 1);
    }
  }
  for (const item of signatureContainers) {
    let depth = 0;
    const emittedMethods = new Set<number>();
    const parent = raw[item.symbol]!;
    for (let index = item.open + 1; index < item.close; index += 1) {
      const token = tokens[index]!;
      if (depth === 0 && token.kind === "identifier") {
        const signature = methodSignatureAt(tokens, index, item.close);
        if (signature !== null && !emittedMethods.has(signature.nameIndex)) {
          const closeParams = matching(tokens, signature.openParams, "(", ")");
          if (closeParams >= 0) {
            emittedMethods.add(signature.nameIndex);
            raw.push({
              name: tokens[signature.nameIndex]!.value,
              kind: "method",
              index: signature.nameIndex,
              nameIndex: signature.nameIndex,
              end: methodSignatureEndLine(tokens, closeParams + 1, item.close),
              exported: parent.exported,
              parent: item.symbol,
            });
          }
        }
      }
      if (token.value === "{") depth += 1;
      else if (token.value === "}") depth = Math.max(0, depth - 1);
    }
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value !== "import" && token.value !== "export" && token.value !== "require") continue;
    if (token.value === "import" && tokens[index + 1]?.value === ".") continue;
    const dynamic = token.value === "import" && tokens[index + 1]?.value === "(";
    if (token.value === "require" && tokens[index + 1]?.value !== "(") continue;
    if ((dynamic || token.value === "require") && tokens[index + 2]?.kind === "string") {
      const specifier = moduleLiteral(tokens[index + 2]);
      if (specifier?.startsWith(".")) imports.push({ specifier, relation: "imports" });
      continue;
    }
    let fromIndex = -1;
    for (let cursor = index + 1; cursor < Math.min(tokens.length, index + 80)
      && tokens[cursor]!.value !== ";" && tokens[cursor]!.line <= token.line + 8; cursor += 1) {
      if (tokens[cursor]!.value === "from" && tokens[cursor + 1]?.kind === "string") { fromIndex = cursor; break; }
    }
    if (fromIndex < 0) {
      if (token.value === "import" && tokens[index + 1]?.kind === "string") {
        const specifier = moduleLiteral(tokens[index + 1]);
        if (specifier?.startsWith(".")) imports.push({ specifier, relation: "imports" });
      }
      continue;
    }
    const specifier = moduleLiteral(tokens[fromIndex + 1]);
    if (!specifier?.startsWith(".")) continue;
    const relation = token.value === "export" ? "reexports" : "imports";
    imports.push({ specifier, relation });

    const addBinding = (local: Token, importedName: string): void => {
      pendingBindings.push({ specifier, relation, importedName, localName: local.value, line: local.line });
    };

    let openBrace = -1;
    for (let cursor = index + 1; cursor < fromIndex; cursor += 1) {
      if (tokens[cursor]!.value === "{") { openBrace = cursor; break; }
    }
    if (openBrace >= 0) {
      if (token.value === "import") {
        let defaultCursor = index + 1;
        if (tokens[defaultCursor]?.value === "type") defaultCursor += 1;
        if (defaultCursor < openBrace && tokens[defaultCursor]?.kind === "identifier") {
          addBinding(tokens[defaultCursor]!, "default");
        }
      }
      const closeBrace = matching(tokens, openBrace, "{", "}");
      if (closeBrace > openBrace && closeBrace < fromIndex) {
        for (let cursor = openBrace + 1; cursor < closeBrace;) {
          if (tokens[cursor]!.value === ",") { cursor += 1; continue; }
          if (tokens[cursor]!.value === "type" && tokens[cursor + 1]?.kind === "identifier") cursor += 1;
          const imported = tokens[cursor];
          if (imported?.kind !== "identifier") { cursor += 1; continue; }
          const local = tokens[cursor + 1]?.value === "as" && tokens[cursor + 2]?.kind === "identifier"
            ? tokens[cursor + 2]!
            : imported;
          addBinding(local, imported.value);
          cursor = local === imported ? cursor + 1 : cursor + 3;
          while (cursor < closeBrace && tokens[cursor]!.value !== ",") cursor += 1;
        }
      }
    } else if (token.value === "import" && tokens[index + 1]?.value === "*"
      && tokens[index + 2]?.value === "as" && tokens[index + 3]?.kind === "identifier") {
      addBinding(tokens[index + 3]!, "*");
    } else if (token.value === "import") {
      let cursor = index + 1;
      if (tokens[cursor]?.value === "type") cursor += 1;
      if (tokens[cursor]?.kind === "identifier" && tokens[cursor + 1]?.value !== "=") {
        addBinding(tokens[cursor]!, "default");
      }
    }
  }
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index]!.value !== "export" || tokens[index + 1]!.value !== "{") continue;
    const close = matching(tokens, index + 1, "{", "}");
    if (close < 0) continue;
    for (let cursor = index + 2; cursor < close; cursor += 1) {
      if (tokens[cursor]!.kind !== "identifier" || tokens[cursor]!.value === "type") continue;
      const found = raw.find((entry) => entry.name === tokens[cursor]!.value && entry.index < index);
      if (found !== undefined) found.exported = true;
      while (cursor < close && tokens[cursor]!.value !== ",") cursor += 1;
    }
  }
  const counts = new Map<string, number>();
  const ids = raw.map((item) => {
    const key = item.kind + "|" + item.name;
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    return "sym:" + path + "#" + item.kind + ":" + item.name + ":" + ordinal;
  });
  const symbols = raw.map((item, index) => ({
    id: ids[index]!,
    name: item.name,
    kind: item.kind,
    lineStart: tokens[item.index]!.line,
    lineEnd: Math.max(tokens[item.index]!.line, item.end),
    exported: item.exported,
    parentId: item.parent === null ? null : ids[item.parent] ?? null,
    searchTerms: documentationSearchTerms(source, tokens[item.index]!.start),
    signature: (() => {
      const start = tokens[item.index]!.start;
      const endToken = tokens.find((token) => token.line > Math.max(tokens[item.index]!.line, item.end));
      const end = endToken?.start ?? Math.min(source.length, start + 512);
      const value = source.slice(start, Math.min(end, start + 512)).split(/[;{\n]/u)[0]!.trim().replace(/\s+/gu, " ");
      return value.length > 0 ? value : null;
    })(),
    qualifiedName: item.parent === null ? item.name : (raw[item.parent]?.name + "." + item.name),
    contentFingerprint: (() => {
      const start = tokens[item.index]!.start;
      const end = Math.min(source.length, start + 2048);
      // Exclude the declaration identifier from the continuity fingerprint so
      // a conservative rename/move match can survive path/name changes while
      // still requiring the same kind and normalized declaration body.
      const rawSnippet = source.slice(start, end);
      const nameOffset = rawSnippet.indexOf(item.name);
      const snippet = nameOffset < 0 ? rawSnippet
        : rawSnippet.slice(0, nameOffset) + "<symbol>" + rawSnippet.slice(nameOffset + item.name.length);
      return digest(snippet.replace(/\s+/gu, " ").trim());
    })(),
    parserVersion: "token-grammar-v1",
    relations: (() => {
      if (item.kind !== "class" && item.kind !== "interface") return [];
      const relation: Array<{ type: "extends" | "implements"; targetName: string; evidence: string }> = [];
      const limit = Math.min(tokens.length, item.nameIndex + 80);
      for (let cursor = item.nameIndex + 1; cursor < limit; cursor += 1) {
        const value = tokens[cursor]!.value;
        if (value !== "extends" && value !== "implements") continue;
        let next = cursor + 1;
        while (next < limit && tokens[next]!.kind === "identifier"
          && tokens[next]!.value !== "extends" && tokens[next]!.value !== "implements") {
          relation.push({ type: value as "extends" | "implements", targetName: tokens[next]!.value, evidence: `declaration_${value}` });
          next += 1;
          if (tokens[next]?.value !== "," && value !== "extends") break;
          if (tokens[next]?.value === ",") next += 1;
        }
      }
      return relation;
    })(),
  }));
  const importBindings = pendingBindings.map((item) => ({
    id: "binding:" + digest(path + "\n" + item.specifier + "\n" + item.relation + "\n" + item.importedName + "\n" + item.localName),
    specifier: item.specifier, relation: item.relation,
    importedName: item.importedName, localName: item.localName, line: item.line,
  }));
  const calls: CallSiteInfo[] = [];
  const ignoredCallNames = new Set([
    "if", "for", "while", "switch", "catch", "with", "function", "class", "new", "return",
    "typeof", "void", "delete", "import", "require", "super",
  ]);
  const language = /\.(?:tsx?|mts|cts)$/iu.test(path) ? "typescript" : "javascript";
  const callerForLine = (line: number): string | null => {
    let selected = -1;
    let selectedSpan = Number.POSITIVE_INFINITY;
    for (let index = 0; index < raw.length; index += 1) {
      const symbol = symbols[index]!;
      if (line < symbol.lineStart || line > symbol.lineEnd) continue;
      const span = symbol.lineEnd - symbol.lineStart;
      if (span < selectedSpan || (span === selectedSpan && symbol.lineStart >= symbols[selected]?.lineStart!)) {
        selected = index;
        selectedSpan = span;
      }
    }
    return selected < 0 ? null : ids[selected]!;
  };
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index]!.value !== "(") continue;
    const calleeIndex = index - 1;
    const callee = tokens[calleeIndex]!;
    if (callee.kind !== "identifier" || ignoredCallNames.has(callee.value)) continue;
    const declaration = raw.some((item) => item.nameIndex === calleeIndex);
    if (declaration) continue;
    let qualifier: string | null = null;
    if (tokens[calleeIndex - 1]?.value === "." && tokens[calleeIndex - 2]?.kind === "identifier") {
      qualifier = tokens[calleeIndex - 2]!.value;
    } else if (tokens[calleeIndex - 1]?.value === "?" && tokens[calleeIndex - 2]?.value === "."
      && tokens[calleeIndex - 3]?.kind === "identifier") {
      qualifier = tokens[calleeIndex - 3]!.value;
    }
    const line = callee.line;
    const callerId = callerForLine(line);
    calls.push({
      id: "call:" + digest(path + "\n" + line + "\n" + (callerId ?? "file") + "\n" + (qualifier ?? "") + "\n" + callee.value + "\n" + calls.length),
      sourcePath: path, callerId, calleeName: callee.value, qualifier, line, language,
      evidence: qualifier === null ? "token_call_identifier" : "token_call_qualified",
      confidence: "static",
    });
  }
  const uniqueImports = new Map<string, ImportInfo>();
  for (const item of imports) uniqueImports.set(item.relation + "|" + item.specifier, item);
  return { symbols, imports: [...uniqueImports.values()], importBindings, calls, scripts: [], parseStatus: partial ? "partial" : "ok" };
}

function parseAdditionalLanguage(source: string, path: string): ParsedFile | null {
  const parsed = parseLanguageSource(source, path);
  if (parsed === null) return null;
  const imports: ImportInfo[] = [];
  const importBindings: ImportBindingInfo[] = [];
  for (const item of parsed.imports) {
    imports.push({ specifier: item.specifier, relation: item.relation });
    if (item.importedName !== undefined && item.localName !== undefined) {
      importBindings.push({
        id: "binding:" + digest(path + "\n" + item.specifier + "\n" + item.relation + "\n" + item.importedName + "\n" + item.localName),
        specifier: item.specifier, relation: item.relation, importedName: item.importedName, localName: item.localName, line: item.line,
      });
    }
  }
  const calls: CallSiteInfo[] = parsed.calls.map((item, index) => {
    const caller = item.callerName === undefined ? undefined
      : [...parsed.symbols].reverse().find((symbol) => symbol.name === item.callerName && symbol.lineStart <= item.line);
    const callerId = caller?.id ?? null;
    return {
      id: "call:" + digest(path + "\n" + item.line + "\n" + (callerId ?? "file") + "\n" + (item.qualifier ?? "") + "\n" + item.calleeName + "\n" + index),
    sourcePath: path, callerId, calleeName: item.calleeName, qualifier: item.qualifier ?? null,
    line: item.line, language: parsed.language, evidence: item.evidence, confidence: "heuristic",
    };
  });
  return { symbols: parsed.symbols.map((symbol) => ({ ...symbol, signature: null, qualifiedName: symbol.name, contentFingerprint: null, parserVersion: parsed.parser, relations: [] })), imports, importBindings, calls, scripts: [], parseStatus: parsed.parseStatus };
}

function parseConfig(source: string, path: string): ParsedFile {
  if (basename(path).toLowerCase() !== "package.json") return { symbols: [], imports: [], importBindings: [], calls: [], scripts: [], parseStatus: "ok" };
  try {
    const parsed: unknown = JSON.parse(source);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid package");
    const object = parsed as Record<string, unknown>;
    const targets = new Set<string>();
    const scripts: ScriptInfo[] = [];
    const scriptMap = object["scripts"];
    const add = (name: string, value: string): void => {
      if (!value.startsWith(".")) return;
      const target = normalizeRelative(join(dirname(path), value).replace(/\\/g, "/"));
      const key = name + "|" + target;
      if (!targets.has(key)) { targets.add(key); scripts.push({ name, target }); }
    };
    if (typeof scriptMap === "object" && scriptMap !== null && !Array.isArray(scriptMap)) {
      for (const [name, command] of Object.entries(scriptMap as Record<string, unknown>)) {
        if (typeof command !== "string") continue;
        const pattern = /(?:^|[\s"'=])((?:\.{1,2}\/)[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?))(?=$|[\s"'?&])/g;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(command)) !== null) add(name, match[1]!);
      }
    }
    const visit = (value: unknown): void => {
      if (typeof value === "string" && value.startsWith(".") && /\.(?:[cm]?[jt]sx?)$/.test(value)) add("package_entry", value);
      else if (Array.isArray(value)) for (const entry of value) visit(entry);
      else if (typeof value === "object" && value !== null) for (const entry of Object.values(value as Record<string, unknown>)) visit(entry);
    };
    for (const key of ["main", "module", "types", "typings", "bin", "exports"]) visit(object[key]);
    return { symbols: [], imports: [], importBindings: [], calls: [], scripts, parseStatus: "ok" };
  } catch {
    return { symbols: [], imports: [], importBindings: [], calls: [], scripts: [], parseStatus: "partial" };
  }
}

function sourceStem(path: string): string {
  const name = basename(path).replace(/\.(test|spec)\.[A-Za-z0-9]+$/i, "");
  return name.slice(0, Math.max(0, name.length - extname(name).length)).toLowerCase();
}

function resolveRelative(sourcePath: string, specifier: string, candidates: Map<string, string>): string | null {
  const base = normalizeRelative(join(dirname(sourcePath), specifier).replace(/\\/g, "/"));
  const extension = extname(base).toLowerCase();
  const hasExt = extension !== "";
  const sourceEquivalent = (replacement: string): string => base.slice(0, -extension.length) + replacement;
  const emittedSourceVariants = extension === ".js"
    ? [sourceEquivalent(".ts"), sourceEquivalent(".tsx")]
    : extension === ".jsx"
      ? [sourceEquivalent(".tsx"), sourceEquivalent(".ts")]
      : extension === ".mjs"
        ? [sourceEquivalent(".mts"), sourceEquivalent(".ts")]
        : extension === ".cjs"
          ? [sourceEquivalent(".cts"), sourceEquivalent(".ts")]
          : [];
  const variants = hasExt
    ? [base, ...emittedSourceVariants, base + ".ts", base + ".tsx", base + ".js", base + ".jsx", base + ".mjs", base + ".cjs", base + ".py", base + ".rs", base + ".go"]
    : [base + ".ts", base + ".tsx", base + ".js", base + ".jsx", base + ".mts", base + ".cts", base + ".mjs", base + ".cjs", base + ".py", base + ".rs", base + ".go",
        base + "/index.ts", base + "/index.tsx", base + "/index.js", base + "/index.jsx", base + "/index.mjs", base + "/index.cjs", base + "/__init__.py", base];
  for (const value of variants) {
    const result = candidates.get(pathKey(value));
    if (result !== undefined) return result;
  }
  return null;
}

function importConfidence(source: string, target: string): Confidence {
  return languageAdapterForPath(source) !== null || languageAdapterForPath(target) !== null ? "heuristic" : "static";
}

/**
 * Read a project file through the canonical path captured after lstat.  A
 * directory entry can be replaced by a symlink between readdir/lstat and the
 * read; reading the canonical path prevents that swap from redirecting the
 * read outside the selected project.  The post-read checks keep the refresh
 * fail-closed when the entry changes while it is being parsed.
 */
function readProjectFileSafely(root: string, absolute: string): { data: Buffer; info: ReturnType<typeof lstatSync> } {
  let before: ReturnType<typeof lstatSync>;
  try { before = lstatSync(absolute); }
  catch { throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file changed during scanning; no index changes were committed"); }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file changed to a non-regular entry; no index changes were committed");
  }
  let canonical: string;
  try { canonical = realpathSync.native(absolute); }
  catch { throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file could not be canonicalized; no index changes were committed"); }
  if (!isWithin(root, canonical)) {
    throw new CodebaseMapError("CODEBASE_PATH_ESCAPE", "a project file resolved outside the configured root; no index changes were committed");
  }
  let data: Buffer;
  try { data = readFileSync(canonical); }
  catch { throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file could not be read; no index changes were committed"); }
  let after: ReturnType<typeof lstatSync>;
  let canonicalAfter: string;
  try {
    after = lstatSync(absolute);
    canonicalAfter = realpathSync.native(absolute);
  } catch {
    throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file changed during scanning; no index changes were committed");
  }
  if (!after.isFile() || after.isSymbolicLink() || !isWithin(root, canonicalAfter)
    || pathKey(canonicalAfter) !== pathKey(canonical)
    || after.size !== before.size || after.mtimeMs !== before.mtimeMs || data.byteLength !== before.size) {
    throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file changed during scanning; no index changes were committed");
  }
  return { data, info: before };
}

function scanProject(root: string, oldHashes: Map<string, string>, parseChanged: boolean, forceReparse = false): {
  files: FileInfo[]; skipped: { too_large: number; binary: number; depth: number }; bytes: number;
} {
  const files: FileInfo[] = [];
  const skipped = { too_large: 0, binary: 0, depth: 0 };
  let bytes = 0;
  let count = 0;
  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) { skipped.depth += 1; return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch { throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project directory could not be read; no index changes were committed"); }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name.toLowerCase())) visit(absolute, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const path = normalizeRelative(relative(root, absolute));
      if (!supportedPath(path) || secretPath(path)) continue;
      count += 1;
      if (count > MAX_FILES) throw new CodebaseMapError("CODEBASE_LIMIT_EXCEEDED", "the project exceeds the V1 supported-file limit; no index changes were committed");
      let info;
      try { info = lstatSync(absolute); }
      catch { throw new CodebaseMapError("CODEBASE_SCAN_INCOMPLETE", "a project file changed during scanning; no index changes were committed"); }
      if (info.size > MAX_FILE_BYTES) { skipped.too_large += 1; continue; }
      bytes += info.size;
      if (bytes > MAX_TOTAL_BYTES) throw new CodebaseMapError("CODEBASE_LIMIT_EXCEEDED", "the project source scan exceeded the V1 byte limit; no index changes were committed");
      const safe = readProjectFileSafely(root, absolute);
      info = safe.info;
      const data = safe.data;
      if (data.includes(0)) { skipped.binary += 1; continue; }
      const contentHash = createHash("sha256").update(data).digest("hex");
      const changed = oldHashes.get(path) !== contentHash;
      const parsed = parseChanged && (changed || forceReparse)
        ? CONFIG_NAMES.has(basename(path).toLowerCase())
          ? parseConfig(data.toString("utf8"), path)
          : languageAdapterForPath(path) !== null
            ? parseAdditionalLanguage(data.toString("utf8").replace(/^\uFEFF/, ""), path)
            : parseSource(data.toString("utf8").replace(/^\uFEFF/, ""), path)
        : null;
      files.push({
        path, category: fileCategory(path), extension: extname(path).toLowerCase(),
        byteSize: data.byteLength, mtimeMs: info.mtimeMs, contentHash, parsed,
      });
    }
  };
  visit(root, 0);
  return { files, skipped, bytes };
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO map_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}

function edgeKey(source: string, target: string, type: string, evidence: string): string {
  return "edge:" + digest(source + "\n" + target + "\n" + type + "\n" + evidence);
}

interface EdgeRebuildOptions {
  /** Rebuild the complete edge set. Used for explicit rebuilds and analyzer changes. */
  full?: boolean;
  /** Paths whose file/symbol/binding/script edge neighbourhood changed. */
  affectedPaths?: ReadonlySet<string>;
  /** Symbol ids from the previous snapshot that disappeared or changed identity. */
  staleSymbolIds?: ReadonlySet<string>;
  /** Binding ids from the previous snapshot that disappeared or changed. */
  staleBindingIds?: ReadonlySet<string>;
}

function rebuildEdges(db: DatabaseSync, options: EdgeRebuildOptions = {}): { count: number; testRelationsLimited: boolean } {
  const full = options.full !== false;
  const affectedPaths = new Set(options.affectedPaths ?? []);
  if (!full && affectedPaths.size === 0) {
    const count = Number((db.prepare("SELECT count(*) AS count FROM map_edges").get() as { count: number }).count);
    const limited = readMeta(db, "relations_limited") === "true";
    return { count, testRelationsLimited: limited };
  }
  if (full) db.exec("DELETE FROM map_edges");
  else {
    const currentSymbolIds = db.prepare(
      `SELECT id FROM map_symbols WHERE path IN (${[...affectedPaths].map(() => "?").join(",")})`,
    ).all(...affectedPaths) as Array<{ id: string }>;
    const currentBindingIds = db.prepare(
      `SELECT id FROM map_import_bindings WHERE source_path IN (${[...affectedPaths].map(() => "?").join(",")})`,
    ).all(...affectedPaths) as Array<{ id: string }>;
    const ids = new Set<string>([
      ...[...affectedPaths].map((path) => `file:${path}`),
      ...currentSymbolIds.map((row) => row.id),
      ...currentBindingIds.map((row) => row.id),
      ...[...affectedPaths].flatMap((path) => [`script:${path}`]),
      ...[...(options.staleSymbolIds ?? [])],
      ...[...(options.staleBindingIds ?? [])],
    ]);
    // Keep each statement well below SQLite's host-parameter limit. A large
    // project can have thousands of changed symbols and paths in one refresh.
    const chunk = <T>(items: readonly T[], size: number): T[][] => {
      const result: T[][] = [];
      for (let index = 0; index < items.length; index += size) result.push([...items.slice(index, index + size)]);
      return result;
    };
    for (const idChunk of chunk([...ids], 200)) {
      const placeholders = idChunk.map(() => "?").join(",");
      db.prepare(`DELETE FROM map_edges WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})`)
        .run(...idChunk, ...idChunk);
    }
    for (const pathChunk of chunk([...affectedPaths], 200)) {
      const predicates = pathChunk.map(() => "source_id LIKE ?").join(" OR ");
      db.prepare(`DELETE FROM map_edges WHERE ${predicates}`)
        .run(...pathChunk.map((path) => `script:${path}:%`));
    }
  }
  const files = db.prepare("SELECT path, category FROM map_files ORDER BY path").all() as Array<{ path: string; category: string }>;
  const candidates = new Map(files.map((item) => [pathKey(item.path), item.path]));
  const categories = new Map(files.map((item) => [item.path, item.category]));
  const seen = new Set<string>();
  const insert = db.prepare("INSERT OR IGNORE INTO map_edges(id,source_id,target_id,type,evidence,confidence) VALUES (?,?,?,?,?,?)");
  const add = (source: string, target: string, type: EdgeType, evidence: string, confidence: Confidence): void => {
    const key = source + "|" + target + "|" + type + "|" + evidence;
    if (seen.has(key)) return;
    seen.add(key);
    insert.run(edgeKey(source, target, type, evidence), source, target, type, evidence, confidence);
  };
  const imports = db.prepare("SELECT source_path,specifier,relation FROM map_imports ORDER BY source_path,specifier,relation").all() as Array<{ source_path: string; specifier: string; relation: "imports" | "reexports" }>;
  for (const item of imports) {
    const target = resolveRelative(item.source_path, item.specifier, candidates);
    if (target === null) continue;
    add("file:" + item.source_path, "file:" + target, item.relation, "static_relative_" + item.relation, importConfidence(item.source_path, target));
    if (categories.get(item.source_path) === "test" && categories.get(target) !== "test") {
      add("file:" + target, "file:" + item.source_path, "test_for", "static_test_import", "static");
    }
  }
  const bindings = db.prepare(
    "SELECT id,source_path,specifier,relation,imported_name,local_name,line FROM map_import_bindings " +
    "ORDER BY source_path,line,local_name",
  ).all() as Array<{
    id: string; source_path: string; specifier: string; relation: "imports" | "reexports";
    imported_name: string; local_name: string; line: number;
  }>;
  const findExport = db.prepare(
    "SELECT id FROM map_symbols WHERE path=? AND name=? AND exported=1 ORDER BY line_start,kind,id",
  );
  for (const item of bindings) {
    const target = resolveRelative(item.source_path, item.specifier, candidates);
    if (target === null) continue;
    const symbols = findExport.all(target, item.imported_name) as Array<{ id: string }>;
    const type = item.relation === "reexports" ? "reexports_symbol" : "imports_symbol";
    for (const symbol of symbols) {
      add(
        item.id, symbol.id, type,
        "static_named_binding:" + item.local_name + "=" + item.imported_name + " from " + item.specifier,
        importConfidence(item.source_path, target),
      );
    }
  }
  const symbolRows = db.prepare(
    "SELECT id,path,name,kind,line_start,line_end,exported,parent_id FROM map_symbols ORDER BY path,line_start,kind,name,id",
  ).all() as Array<{ id: string; path: string; name: string; kind: string; line_start: number; line_end: number; exported: number; parent_id: string | null }>;
  const symbolsById = new Map(symbolRows.map((row) => [row.id, row]));
  const symbolsByPathName = new Map<string, Array<typeof symbolRows[number]>>();
  for (const row of symbolRows) {
    const key = row.path + "\n" + row.name;
    const bucket = symbolsByPathName.get(key) ?? [];
    bucket.push(row);
    symbolsByPathName.set(key, bucket);
  }
  const relationRows = db.prepare(
    "SELECT r.source_id,r.target_name,r.type,r.evidence,s.path FROM map_symbol_relations r JOIN map_symbols s ON s.id=r.source_id ORDER BY r.source_id,r.target_name",
  ).all() as Array<{ source_id: string; target_name: string; type: "extends" | "implements"; evidence: string; path: string }>;
  for (const relation of relationRows) {
    const targets = symbolsByPathName.get(relation.path + "\n" + relation.target_name) ?? [];
    for (const target of targets) {
      if (target.id === relation.source_id) continue;
      add(relation.source_id, target.id, relation.type as EdgeType, relation.evidence, "static");
    }
  }
  const bindingsByPathLocal = new Map<string, Array<typeof bindings[number]>>();
  for (const binding of bindings) {
    const key = binding.source_path + "\n" + binding.local_name;
    const bucket = bindingsByPathLocal.get(key) ?? [];
    bucket.push(binding);
    bindingsByPathLocal.set(key, bucket);
  }
  const callRows = db.prepare(
    "SELECT id,source_path,source_id,callee_name,qualifier,call_line,language,evidence,confidence FROM map_calls ORDER BY source_path,call_line,id",
  ).all() as Array<{
    id: string; source_path: string; source_id: string; callee_name: string; qualifier: string | null;
    call_line: number; language: string; evidence: string; confidence: Confidence;
  }>;
  const updateCall = db.prepare("UPDATE map_calls SET target_id=?,resolution=?,evidence=?,confidence=?,analyzer_version=? WHERE id=?");
  const allowedTarget = (row: typeof symbolRows[number]): boolean => ["function", "method", "variable", "class"].includes(row.kind);
  for (const call of callRows) {
    const caller = symbolsById.get(call.source_id);
    const targetCandidates: Array<typeof symbolRows[number]> = [];
    let resolutionEvidence = call.evidence;
    const addCandidates = (rows: Array<typeof symbolRows[number]>): void => {
      for (const row of rows) if (allowedTarget(row) && !targetCandidates.some((existing) => existing.id === row.id)) targetCandidates.push(row);
    };
    const imported = call.qualifier === null
      ? bindingsByPathLocal.get(call.source_path + "\n" + call.callee_name) ?? []
      : bindingsByPathLocal.get(call.source_path + "\n" + call.qualifier) ?? [];
    const importedBinding = imported.length === 1 ? imported[0] : undefined;
    let forceCandidate = false;
    if (importedBinding !== undefined) {
      const targetPath = resolveRelative(call.source_path, importedBinding.specifier, candidates);
      if (targetPath !== null) {
        if (importedBinding.imported_name === "*") {
          addCandidates((symbolsByPathName.get(targetPath + "\n" + call.callee_name) ?? [])
            .filter((row) => row.exported === 1));
          resolutionEvidence = "static_namespace_import_call";
        } else if (importedBinding.imported_name !== "default") {
          if (call.qualifier === null) {
            addCandidates(symbolsByPathName.get(targetPath + "\n" + importedBinding.imported_name) ?? []);
            resolutionEvidence = "static_imported_call";
          } else {
            const owners = (symbolsByPathName.get(targetPath + "\n" + importedBinding.imported_name) ?? [])
              .filter((row) => row.exported === 1);
            for (const owner of owners) {
              addCandidates((symbolsByPathName.get(targetPath + "\n" + call.callee_name) ?? [])
                .filter((row) => row.parent_id === owner.id && row.kind === "method"));
            }
            forceCandidate = true;
            resolutionEvidence = "candidate_imported_member_call";
          }
        } else {
          if (call.qualifier === null) {
            const exportedFunctions = symbolRows.filter((row) => row.path === targetPath && row.exported === 1 && ["function", "method", "class"].includes(row.kind));
            if (exportedFunctions.length === 1) addCandidates(exportedFunctions);
            resolutionEvidence = "candidate_default_import_call";
          } else {
            forceCandidate = true;
            resolutionEvidence = "candidate_default_import_member_call";
          }
        }
      }
    } else if (call.qualifier === null) {
      let local = symbolsByPathName.get(call.source_path + "\n" + call.callee_name) ?? [];
      if (caller?.parent_id !== null && caller?.parent_id !== undefined) {
        const sameParent = local.filter((row) => row.parent_id === caller.parent_id);
        if (sameParent.length > 0) local = sameParent;
      }
      addCandidates(local);
      resolutionEvidence = "static_local_call";
    } else if (call.qualifier === "this" || call.qualifier === "self") {
      const local = symbolsByPathName.get(call.source_path + "\n" + call.callee_name) ?? [];
      addCandidates(caller?.parent_id === null || caller?.parent_id === undefined
        ? [] : local.filter((row) => row.parent_id === caller.parent_id));
      resolutionEvidence = "static_receiver_call";
    } else {
      const classRows = symbolsByPathName.get(call.source_path + "\n" + call.qualifier) ?? [];
      for (const classRow of classRows) {
        addCandidates((symbolsByPathName.get(call.source_path + "\n" + call.callee_name) ?? [])
          .filter((row) => row.parent_id === classRow.id));
      }
      resolutionEvidence = "candidate_dynamic_receiver_call";
    }
    const resolved = targetCandidates.length === 1 ? targetCandidates[0]! : undefined;
    const resolution: CallResolution = forceCandidate ? "candidate" : resolved === undefined
      ? targetCandidates.length > 1 ? "candidate" : (call.qualifier === null && importedBinding === undefined ? "unresolved" : "candidate")
      : "confirmed";
    const confidence: Confidence = call.confidence === "static" && resolution === "confirmed" ? "static" : "heuristic";
    const targetId = resolved !== undefined && resolution === "confirmed" ? resolved.id : null;
    updateCall.run(targetId, resolution, resolutionEvidence, confidence, CODEBASE_MAP_ANALYZER_VERSION, call.id);
    if (resolved !== undefined && resolution === "confirmed") {
      add(call.source_id, resolved.id, "calls", `call_line:${call.call_line}:${resolutionEvidence}`, confidence);
    }
  }
  const tests = files.filter((item) => item.category === "test");
  const sources = files.filter((item) => item.category === "source");
  const sourcesByStem = new Map<string, Array<{ path: string; withoutExtension: string }>>();
  for (const source of sources) {
    const stem = sourceStem(source.path);
    const bucket = sourcesByStem.get(stem) ?? [];
    bucket.push({ path: source.path, withoutExtension: source.path.slice(0, Math.max(0, source.path.length - extname(source.path).length)).toLowerCase() });
    sourcesByStem.set(stem, bucket);
  }
  let testRelationCount = 0;
  let testRelationsLimited = false;
  for (const test of tests) {
    const stem = sourceStem(test.path);
    const testWithoutExt = test.path.replace(/\.(test|spec)\.[A-Za-z0-9]+$/i, "").toLowerCase();
    for (const source of sourcesByStem.get(stem) ?? []) {
      const testDir = dirname(test.path).toLowerCase();
      if (source.withoutExtension === testWithoutExt || /(^|\/)(test|tests|__tests__)(\/|$)/.test(testDir)) {
        if (testRelationCount >= MAX_TEST_RELATION_EDGES) {
          testRelationsLimited = true;
          break;
        }
        add("file:" + source.path, "file:" + test.path, "test_for", "test_filename_convention", "heuristic");
        testRelationCount += 1;
      }
    }
    if (testRelationsLimited) break;
  }
  const scripts = db.prepare("SELECT package_path,name,target_specifier FROM map_scripts ORDER BY package_path,name,target_specifier").all() as Array<{ package_path: string; name: string; target_specifier: string }>;
  for (const item of scripts) {
    const target = resolveRelative(item.package_path, item.target_specifier, candidates);
    if (target !== null) add("script:" + item.package_path + ":" + item.name, "file:" + target, "script_entry", "package_json_path_reference", "config");
  }
  return { count: seen.size, testRelationsLimited };
}

function indexFile(db: DatabaseSync, file: FileInfo): void {
  db.prepare("DELETE FROM map_search WHERE path=?").run(file.path);
  db.prepare("DELETE FROM map_calls WHERE source_path=?").run(file.path);
  db.prepare("DELETE FROM map_files WHERE path=?").run(file.path);
  db.prepare("INSERT INTO map_files(path,category,extension,byte_size,mtime_ms,content_hash,parse_status) VALUES (?,?,?,?,?,?,?)")
    .run(file.path, file.category, file.extension, file.byteSize, file.mtimeMs, file.contentHash, file.parsed?.parseStatus ?? "ok");
  const searchInsert = db.prepare("INSERT INTO map_search(entity_id,entity_type,path,label,content) VALUES (?,?,?,?,?)");
  searchInsert.run("file:" + file.path, "file", file.path, file.path, file.path + " " + file.category);
  if (file.parsed === null) return;
  const symbolInsert = db.prepare("INSERT INTO map_symbols(id,path,name,kind,line_start,line_end,exported,parent_id,signature,qualified_name,content_fingerprint,parser_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  const relationInsert = db.prepare("INSERT OR IGNORE INTO map_symbol_relations(source_id,target_name,type,evidence) VALUES (?,?,?,?)");
  for (const symbol of file.parsed.symbols) {
    symbolInsert.run(symbol.id, file.path, symbol.name, symbol.kind, symbol.lineStart, symbol.lineEnd, symbol.exported ? 1 : 0, symbol.parentId, symbol.signature, symbol.qualifiedName, symbol.contentFingerprint, symbol.parserVersion);
    searchInsert.run(
      symbol.id, "symbol", file.path, symbol.name,
      symbol.name + " " + symbol.kind + " " + file.path + (symbol.exported ? " exported" : "") + " " + symbol.searchTerms,
    );
    for (const relation of symbol.relations) relationInsert.run(symbol.id, relation.targetName, relation.type, relation.evidence);
  }
  const importInsert = db.prepare("INSERT OR IGNORE INTO map_imports(source_path,specifier,relation) VALUES (?,?,?)");
  for (const item of file.parsed.imports) importInsert.run(file.path, item.specifier, item.relation);
  const bindingInsert = db.prepare("INSERT OR IGNORE INTO map_import_bindings(id,source_path,specifier,relation,imported_name,local_name,line) VALUES (?,?,?,?,?,?,?)");
  for (const item of file.parsed.importBindings) {
    bindingInsert.run(item.id, file.path, item.specifier, item.relation, item.importedName, item.localName, item.line);
  }
  const callInsert = db.prepare("INSERT OR IGNORE INTO map_calls(id,source_path,source_id,callee_name,qualifier,call_line,language,target_id,resolution,evidence,confidence,analyzer_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const item of file.parsed.calls) {
    const sourceId = item.callerId ?? "file:" + file.path;
    callInsert.run(item.id, file.path, sourceId, item.calleeName, item.qualifier, item.line, item.language, null, "unresolved", item.evidence, item.confidence, CODEBASE_MAP_ANALYZER_VERSION);
  }
  const scriptInsert = db.prepare("INSERT OR IGNORE INTO map_scripts(package_path,name,target_specifier) VALUES (?,?,?)");
  for (const item of file.parsed.scripts) scriptInsert.run(file.path, item.name, item.target);
}

interface FileRow { path: string; content_hash: string; byte_size: number; category: FileCategory; extension: string; mtime_ms: number }
function fileRows(db: DatabaseSync): FileRow[] {
  return db.prepare("SELECT path,content_hash,byte_size,category,extension,mtime_ms FROM map_files ORDER BY path").all() as FileRow[];
}

interface HistorySymbolRow {
  id: string; path: string; name: string; kind: string; signature: string | null;
  qualified_name: string | null; content_fingerprint: string | null;
}

function symbolRowsForHistory(db: DatabaseSync): HistorySymbolRow[] {
  return db.prepare(
    "SELECT id,path,name,kind,signature,qualified_name,content_fingerprint FROM map_symbols ORDER BY path,line_start,kind,name,id",
  ).all() as HistorySymbolRow[];
}

/**
 * Return bounded, evidence-backed symbol changes for the Temporal Knowledge
 * projector.  The map remains authoritative for structural state; this is a
 * compact delta derived from the committed before/after snapshots.  Symbols
 * with an unchanged identity and fingerprint are omitted, and ambiguous
 * fingerprint matches are never promoted to a move.
 */
function changedSymbolDescriptors(
  previous: HistorySymbolRow[],
  current: HistorySymbolRow[],
  changedPaths: ReadonlySet<string>,
  limit = 512,
): { rows: Array<Record<string, unknown>>; truncated: boolean } {
  const previousById = new Map(previous.map((row) => [row.id, row]));
  const currentById = new Map(current.map((row) => [row.id, row]));
  const byFingerprint = new Map<string, HistorySymbolRow[]>();
  for (const row of previous) {
    if (row.content_fingerprint === null || row.content_fingerprint === "") continue;
    const key = `${row.kind}\n${row.content_fingerprint}`;
    const bucket = byFingerprint.get(key) ?? [];
    bucket.push(row);
    byFingerprint.set(key, bucket);
  }
  const rows: Array<Record<string, unknown>> = [];
  let total = 0;
  const add = (row: Record<string, unknown>): void => { total += 1; if (rows.length < limit) rows.push(row); };
  for (const old of previous) {
    if (!changedPaths.has(old.path) || currentById.has(old.id)) continue;
    add({ id: old.id, path: old.path, name: old.name, kind: old.kind, signature: old.signature, qualified_name: old.qualified_name, change: "removed" });
  }
  for (const next of current) {
    if (!changedPaths.has(next.path)) continue;
    const old = previousById.get(next.id);
    if (old !== undefined) {
      const unchanged = old.path === next.path && old.name === next.name && old.kind === next.kind
        && old.signature === next.signature && old.qualified_name === next.qualified_name
        && old.content_fingerprint === next.content_fingerprint;
      if (unchanged) continue;
      add({ id: next.id, path: next.path, name: next.name, kind: next.kind, signature: next.signature, qualified_name: next.qualified_name, change: "changed", previous_id: old.id });
      continue;
    }
    const fingerprint = next.content_fingerprint === null || next.content_fingerprint === ""
      ? undefined : byFingerprint.get(`${next.kind}\n${next.content_fingerprint}`);
    const continuity = fingerprint?.length === 1 ? fingerprint[0] : undefined;
    add({ id: next.id, path: next.path, name: next.name, kind: next.kind, signature: next.signature, qualified_name: next.qualified_name, change: continuity !== undefined && continuity.path !== next.path ? "moved" : "created", ...(continuity === undefined ? {} : { previous_id: continuity.id }) });
  }
  return { rows, truncated: total > limit };
}

/**
 * Record only unique, evidence-backed continuity candidates.  A match is
 * accepted when the normalized declaration fingerprint and kind are unique;
 * path/name changes are then classified for consumers.  Ambiguous candidates
 * are intentionally omitted so they cannot become a false identity claim.
 */
function reconcileSymbolHistory(db: DatabaseSync, previous: HistorySymbolRow[], sourceRevision: string): number {
  const current = symbolRowsForHistory(db);
  const byFingerprint = new Map<string, HistorySymbolRow[]>();
  for (const row of current) {
    if (row.content_fingerprint === null || row.content_fingerprint === "") continue;
    const key = row.kind + "\n" + row.content_fingerprint;
    const bucket = byFingerprint.get(key) ?? [];
    bucket.push(row);
    byFingerprint.set(key, bucket);
  }
  const insert = db.prepare(
    "INSERT OR IGNORE INTO map_symbol_history(previous_id,current_id,previous_path,current_path,previous_name,current_name,kind,continuity,confidence,evidence,source_revision) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  let recorded = 0;
  for (const old of previous) {
    const exact = current.find((row) => row.id === old.id);
    const candidates = exact !== undefined ? [exact] : old.content_fingerprint === null ? []
      : (byFingerprint.get(old.kind + "\n" + old.content_fingerprint) ?? []);
    if (candidates.length !== 1) continue;
    const next = candidates[0]!;
    if (next.id === old.id && next.path === old.path && next.name === old.name) continue;
    const continuity = next.path === old.path
      ? (next.name === old.name ? "unchanged" : "renamed")
      : (next.name === old.name ? "moved" : "renamed_and_moved");
    const evidence = next.path === old.path ? "unique_kind_and_content_fingerprint" : "unique_kind_and_content_fingerprint_across_paths";
    insert.run(old.id, next.id, old.path, next.path, old.name, next.name, old.kind, continuity, "candidate", evidence, sourceRevision);
    recorded += 1;
  }
  return recorded;
}

export interface CodebaseRefreshResult {
  status: "PASS" | "INCONCLUSIVE"; refreshed_at: string;
  changes: { added: number; updated: number; deleted: number; unchanged: number };
  files: number; symbols: number; edges: number; complete: boolean;
  skipped: { too_large: number; binary: number; depth: number; parse_partial: number; relations_limited: boolean };
  bytes_scanned: number; duration_ms: number; limitations: string[];
}

export interface CodebaseRefreshCommit {
  result: CodebaseRefreshResult;
  changed_symbols: Array<Record<string, unknown>>;
  changed_symbols_truncated: boolean;
  changed_relations: Array<Record<string, unknown>>;
  changed_relations_truncated: boolean;
}

interface HistoryEdgeRow {
  id: string;
  source_id: string;
  target_id: string;
  type: string;
  evidence: string;
  confidence: string;
}

function codebaseEdgeRows(db: DatabaseSync): HistoryEdgeRow[] {
  return db.prepare("SELECT id,source_id,target_id,type,evidence,confidence FROM map_edges ORDER BY source_id,target_id,type,evidence")
    .all() as HistoryEdgeRow[];
}

/**
 * Return a bounded edge delta between the old and newly committed Codebase Map
 * snapshots. Map edges are static observations; the delta records their source
 * evidence and confidence without claiming runtime execution or causality.
 */
function changedEdgeDescriptors(
  previous: HistoryEdgeRow[],
  current: HistoryEdgeRow[],
  limit = 512,
): { rows: Array<Record<string, unknown>>; truncated: boolean } {
  const keyOf = (row: HistoryEdgeRow): string => `${row.source_id}\n${row.target_id}\n${row.type}\n${row.evidence}`;
  const before = new Map(previous.map((row) => [keyOf(row), row]));
  const after = new Map(current.map((row) => [keyOf(row), row]));
  const rows: Array<Record<string, unknown>> = [];
  let total = 0;
  const add = (row: Record<string, unknown>): void => { total += 1; if (rows.length < limit) rows.push(row); };

  for (const [key, old] of before) {
    const next = after.get(key);
    if (next === undefined) {
      add({ id: old.id, from: old.source_id, to: old.target_id, relationType: old.type, evidence: old.evidence, confidence: old.confidence, change: "removed" });
    } else if (old.confidence !== next.confidence) {
      add({ id: next.id, from: next.source_id, to: next.target_id, relationType: next.type, evidence: next.evidence, confidence: next.confidence, previousConfidence: old.confidence, change: "changed" });
    }
  }
  for (const [key, next] of after) {
    if (before.has(key)) continue;
    add({ id: next.id, from: next.source_id, to: next.target_id, relationType: next.type, evidence: next.evidence, confidence: next.confidence, change: "added" });
  }
  return { rows, truncated: total > limit };
}

export function refreshCodebaseMap(root: string, options: { cacheDir?: string; rebuild?: boolean; now?: Date; onCommit?: (commit: CodebaseRefreshCommit) => void } = {}): CodebaseRefreshResult {
  const config = configFor(root, options.cacheDir);
  const started = performance.now();
  const db = openWritable(config, options.rebuild === true);
  try {
    const oldRows = fileRows(db);
    const previousSymbols = symbolRowsForHistory(db);
    const previousBindings = db.prepare("SELECT id,source_path FROM map_import_bindings").all() as Array<{ id: string; source_path: string }>;
    const old = new Map(oldRows.map((item) => [item.path, item.content_hash]));
    const analyzerChanged = readMeta(db, "analyzer_version") !== CODEBASE_MAP_ANALYZER_VERSION;
    const scan = scanProject(config.root, old, true, analyzerChanged);
    const current = new Set(scan.files.map((item) => item.path));
    const removed = oldRows.filter((item) => !current.has(item.path));
    const added = scan.files.filter((item) => !old.has(item.path));
    const updated = scan.files.filter((item) => old.has(item.path) && (analyzerChanged || old.get(item.path) !== item.contentHash));
    const unchanged = scan.files.filter((item) => !analyzerChanged && old.get(item.path) === item.contentHash);
    const parsePartial = scan.files.filter((item) => item.parsed?.parseStatus === "partial").length;
    let testRelationsLimited = false;
    let temporalDelta: { rows: Array<Record<string, unknown>>; truncated: boolean } = { rows: [], truncated: false };
    let temporalEdgeDelta: { rows: Array<Record<string, unknown>>; truncated: boolean } = { rows: [], truncated: false };
    const refreshedAt = (options.now ?? new Date()).toISOString();
    db.exec("PRAGMA foreign_keys=ON");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of removed) {
        db.prepare("DELETE FROM map_search WHERE path=?").run(item.path);
        db.prepare("DELETE FROM map_calls WHERE source_path=?").run(item.path);
        db.prepare("DELETE FROM map_files WHERE path=?").run(item.path);
      }
      for (const file of scan.files) {
        if (analyzerChanged || !old.has(file.path) || old.get(file.path) !== file.contentHash) indexFile(db, file);
        else db.prepare("UPDATE map_files SET byte_size=?,mtime_ms=? WHERE path=?").run(file.byteSize, file.mtimeMs, file.path);
      }
      const changedPaths = new Set<string>([
        ...removed.map((item) => item.path),
        ...added.map((item) => item.path),
        ...updated.map((item) => item.path),
      ]);
      // Capture existing edges only for a changed snapshot. This keeps a warm,
      // unchanged refresh on the existing no-publication path.
      const previousEdges = options.onCommit === undefined || changedPaths.size === 0 ? [] : codebaseEdgeRows(db);
      const staleSymbolIds = new Set(previousSymbols.filter((item) => changedPaths.has(item.path)).map((item) => item.id));
      const staleBindingIds = new Set(previousBindings.filter((item) => changedPaths.has(item.source_path)).map((item) => item.id));
      const edgeResult = rebuildEdges(db, {
        full: options.rebuild === true || analyzerChanged,
        affectedPaths: changedPaths,
        staleSymbolIds,
        staleBindingIds,
      });
      if (options.onCommit !== undefined && changedPaths.size > 0) {
        temporalEdgeDelta = changedEdgeDescriptors(previousEdges, codebaseEdgeRows(db));
      }
      setMeta(db, "last_edge_rebuild_scope", changedPaths.size === 0
        ? "unchanged"
        : options.rebuild === true || analyzerChanged ? "full" : "incremental");
      reconcileSymbolHistory(db, previousSymbols, refreshedAt);
      temporalDelta = changedSymbolDescriptors(previousSymbols, symbolRowsForHistory(db), changedPaths);
      testRelationsLimited = edgeResult.testRelationsLimited;
      const complete = scan.skipped.too_large === 0 && scan.skipped.binary === 0 && scan.skipped.depth === 0
        && parsePartial === 0 && !testRelationsLimited;
      const totals = db.prepare("SELECT (SELECT count(*) FROM map_files) AS files,(SELECT count(*) FROM map_symbols) AS symbols").get() as { files: number; symbols: number };
      setMeta(db, "analyzer_version", CODEBASE_MAP_ANALYZER_VERSION);
      setMeta(db, "last_refresh_at", refreshedAt);
      setMeta(db, "complete", String(complete));
      setMeta(db, "file_count", String(totals.files));
      setMeta(db, "symbol_count", String(totals.symbols));
      setMeta(db, "edge_count", String(edgeResult.count));
      setMeta(db, "skipped_too_large", String(scan.skipped.too_large));
      setMeta(db, "skipped_binary", String(scan.skipped.binary));
      setMeta(db, "skipped_depth", String(scan.skipped.depth));
      setMeta(db, "parse_partial", String(parsePartial));
      setMeta(db, "relations_limited", String(testRelationsLimited));
      db.exec("COMMIT");
      const result: CodebaseRefreshResult = {
        status: complete ? "PASS" : "INCONCLUSIVE", refreshed_at: refreshedAt,
        changes: { added: added.length, updated: updated.length, deleted: removed.length, unchanged: unchanged.length },
        files: Number(totals.files), symbols: Number(totals.symbols), edges: edgeResult.count,
        complete, skipped: { ...scan.skipped, parse_partial: parsePartial, relations_limited: testRelationsLimited },
        bytes_scanned: scan.bytes, duration_ms: Number((performance.now() - started).toFixed(3)),
        limitations: [
          "JavaScript and TypeScript use the existing token parser; Python, Rust and Go use bounded grammar adapters with heuristic import edges.",
          "JavaScript and TypeScript resolve bounded identifier/import calls; language adapters emit heuristic line-level calls. Runtime dispatch, macro expansion, build tags, decorators, package metadata and dynamic imports remain unknown.",
          "Static import and export edges do not prove runtime execution.",
          ...(testRelationsLimited ? [`Filename-based test links were capped at ${MAX_TEST_RELATION_EDGES}; test-link coverage is incomplete.`] : []),
          ...(complete ? [] : ["Some files or syntax were skipped; coverage is incomplete."]),
        ],
      };
      // Consumers may project a compact history event only after the structural
      // snapshot is committed. Observer failures never roll back the map or
      // change the refresh result.
      try {
        options.onCommit?.({
          result,
          changed_symbols: temporalDelta.rows,
          changed_symbols_truncated: temporalDelta.truncated,
          changed_relations: temporalEdgeDelta.rows,
          changed_relations_truncated: temporalEdgeDelta.truncated,
        });
      } catch { /* advisory observer */ }
      return result;
    } catch {
      try { db.exec("ROLLBACK"); } catch { /* keep the original error */ }
      throw new CodebaseMapError("CODEBASE_REFRESH_FAILED", "the refresh transaction failed; the previous committed map remains available");
    }
  } finally {
    db.close();
  }
}

function indexStatus(db: DatabaseSync): Record<string, unknown> {
  const at = readMeta(db, "last_refresh_at");
  const analyzerVersion = readMeta(db, "analyzer_version") ?? "unknown";
  const schemaVersion = readMeta(db, "schema_version") ?? "unknown";
  const analyzerOutdated = schemaVersion === "3" || analyzerVersion !== CODEBASE_MAP_ANALYZER_VERSION;
  return {
    schema_version: Number(schemaVersion) || schemaVersion,
    analyzer_version: analyzerVersion,
    analyzer_outdated: analyzerOutdated,
    edge_rebuild_scope: readMeta(db, "last_edge_rebuild_scope") ?? "unknown",
    refreshed_at: at || null,
    freshness: !at ? "not_refreshed" : analyzerOutdated ? "analyzer_outdated" : "as_of_last_refresh",
    coverage: readMeta(db, "complete") === "true" ? "complete_at_last_refresh" : "partial_or_unknown",
  };
}

function freshnessCheck(config: Config, db: DatabaseSync): Record<string, unknown> {
  const rows = fileRows(db);
  const old = new Map(rows.map((item) => [item.path, item.content_hash]));
  const scan = scanProject(config.root, old, false);
  const current = new Map(scan.files.map((item) => [item.path, item.contentHash]));
  let changed = 0;
  for (const item of rows) if (current.get(item.path) !== item.content_hash) changed += 1;
  for (const path of current.keys()) if (!old.has(path)) changed += 1;
  const complete = scan.skipped.too_large === 0 && scan.skipped.binary === 0 && scan.skipped.depth === 0;
  const analyzerCurrent = readMeta(db, "analyzer_version") === CODEBASE_MAP_ANALYZER_VERSION;
  return {
    freshness: !complete ? "inconclusive" : !analyzerCurrent ? "analyzer_outdated" : changed === 0 ? "current_at_check" : "changes_detected",
    analyzer_version_current: analyzerCurrent,
    checked_at: new Date().toISOString(), changed_or_unindexed_files: changed,
    scanned_files: scan.files.length, bytes_scanned: scan.bytes,
  };
}

export function getCodebaseMapStats(root: string, options: { cacheDir?: string; verifyFreshness?: boolean } = {}): Record<string, unknown> {
  const config = configFor(root, options.cacheDir);
  const db = openReadonly(config);
  try {
    const files = db.prepare("SELECT category,count(*) AS count FROM map_files GROUP BY category ORDER BY category").all() as Array<{ category: string; count: number }>;
    const symbols = db.prepare("SELECT kind,count(*) AS count FROM map_symbols GROUP BY kind ORDER BY kind").all() as Array<{ kind: string; count: number }>;
    const edges = db.prepare("SELECT type,confidence,count(*) AS count FROM map_edges GROUP BY type,confidence ORDER BY type,confidence").all() as Array<{ type: string; confidence: string; count: number }>;
    const calls = db.prepare("SELECT resolution,confidence,count(*) AS count FROM map_calls GROUP BY resolution,confidence ORDER BY resolution,confidence").all() as Array<{ resolution: string; confidence: string; count: number }>;
    const total = db.prepare("SELECT count(*) AS files,coalesce(sum(byte_size),0) AS bytes FROM map_files").get() as { files: number; bytes: number };
    return {
      operation: "stats", index: indexStatus(db),
      totals: {
        files: Number(total.files), indexed_source_bytes: Number(total.bytes),
        symbols: symbols.reduce((sum, item) => sum + Number(item.count), 0),
        edges: edges.reduce((sum, item) => sum + Number(item.count), 0),
      },
      files_by_category: Object.fromEntries(files.map((item) => [item.category, Number(item.count)])),
      symbols_by_kind: Object.fromEntries(symbols.map((item) => [item.kind, Number(item.count)])),
      edges_by_type_and_confidence: edges.map((item) => ({ type: item.type, confidence: item.confidence, count: Number(item.count) })),
      calls_by_resolution_and_confidence: calls.map((item) => ({ resolution: item.resolution, confidence: item.confidence, count: Number(item.count) })),
      skipped_at_last_refresh: {
        too_large: Number(readMeta(db, "skipped_too_large") ?? 0),
        binary: Number(readMeta(db, "skipped_binary") ?? 0),
        depth: Number(readMeta(db, "skipped_depth") ?? 0),
        parse_partial: Number(readMeta(db, "parse_partial") ?? 0),
        relations_limited: readMeta(db, "relations_limited") === "true",
      },
      ...(options.verifyFreshness === true ? { freshness_check: freshnessCheck(config, db) } : {}),
      limitations: [
        "Without freshness_check, changes since refreshed_at are unknown.",
        "Confirmed calls are bounded static observations, not proof of runtime execution; candidates and unresolved calls are reported separately.",
        "Test filename links are heuristic unless confirmed by a test import.",
      ],
    };
  } finally { db.close(); }
}

function queryTokens(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 12);
}

interface RelatedQueryOptions {
  type?: string;
  types?: readonly string[];
  direction?: "outgoing" | "incoming";
  limit?: number;
}

function related(db: DatabaseSync, path: string, options: RelatedQueryOptions = {}): Array<Record<string, unknown>> {
  const fileId = "file:" + path;
  const conditions: string[] = [];
  const params: Array<string | number> = [fileId, fileId];
  if (options.direction === "outgoing") {
    conditions.push("source_id=?");
    params.push(fileId);
  } else if (options.direction === "incoming") {
    conditions.push("target_id=?");
    params.push(fileId);
  } else {
    conditions.push("(source_id=? OR target_id=?)");
    params.push(fileId, fileId);
  }
  const types = options.types ?? (options.type === undefined ? undefined : [options.type]);
  if (types !== undefined && types.length > 0) {
    conditions.push("type IN (" + types.map(() => "?").join(",") + ")");
    params.push(...types);
  }
  let sql =
    "SELECT type,evidence,confidence,CASE WHEN source_id=? THEN substr(target_id,6) ELSE substr(source_id,6) END AS path," +
    "CASE WHEN source_id=? THEN 'outgoing' ELSE 'incoming' END AS direction " +
    "FROM map_edges WHERE " + conditions.join(" AND ") + " ORDER BY type,path";
  if (options.limit !== undefined) {
    sql += " LIMIT ?";
    params.push(options.limit);
  }
  const rows = db.prepare(sql).all(...params) as Array<{ type: string; evidence: string; confidence: string; path: string; direction: string }>;
  return rows.filter((item) => item.path !== path).map((item) => ({
    path: item.path, relation: item.type, evidence: item.evidence,
    confidence: item.confidence, direction: item.direction,
  }));
}

function relatedTests(db: DatabaseSync, path: string, limit?: number): Array<Record<string, unknown>> {
  return related(db, path, { type: "test_for", direction: "outgoing", limit })
    .map((item) => ({ path: item["path"], evidence: item["evidence"], confidence: item["confidence"] }));
}

function importedSymbols(db: DatabaseSync, path: string, limit?: number): Array<Record<string, unknown>> {
  let sql =
    "SELECT b.local_name,b.imported_name,b.specifier,b.line,s.path AS target_path,s.name AS target_name," +
    "s.kind AS target_kind,s.line_start AS target_line_start,s.line_end AS target_line_end,e.type,e.evidence,e.confidence " +
    "FROM map_import_bindings b JOIN map_edges e ON e.source_id=b.id " +
    "JOIN map_symbols s ON s.id=e.target_id WHERE b.source_path=? AND e.type IN ('imports_symbol','reexports_symbol') " +
    "ORDER BY b.line,b.local_name,s.line_start,s.name";
  const params: Array<string | number> = [path];
  if (limit !== undefined) {
    sql += " LIMIT ?";
    params.push(limit);
  }
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  return rows.map((item) => ({
    local_name: item["local_name"], imported_name: item["imported_name"], specifier: item["specifier"],
    source_line: Number(item["line"]), relation: item["type"], evidence: item["evidence"],
    confidence: item["confidence"],
    target: {
      path: item["target_path"], name: item["target_name"], kind: item["target_kind"],
      line_start: Number(item["target_line_start"]), line_end: Number(item["target_line_end"]),
    },
  }));
}

function entryPoints(db: DatabaseSync, path: string, limit?: number): Array<Record<string, unknown>> {
  let sql = "SELECT source_id,evidence,confidence FROM map_edges WHERE target_id=? AND type='script_entry' ORDER BY source_id";
  const params: Array<string | number> = ["file:" + path];
  if (limit !== undefined) {
    sql += " LIMIT ?";
    params.push(limit);
  }
  const rows = db.prepare(sql).all(...params) as Array<{ source_id: string; evidence: string; confidence: string }>;
  return rows.map((item) => ({
    script: item.source_id.slice("script:".length),
    evidence: item.evidence,
    confidence: item.confidence,
  }));
}

function resultLimit(value: number | undefined): number {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_RESULT_LIMIT)) {
    throw new CodebaseMapError("CODEBASE_LIMIT_INVALID", "limit must be an integer from 1 through " + MAX_RESULT_LIMIT);
  }
  return value ?? DEFAULT_RESULT_LIMIT;
}

const GRAPH_EDGE_TYPES = new Set<EdgeType>([
  "imports", "reexports", "imports_symbol", "reexports_symbol", "test_for", "script_entry", "calls", "extends", "implements",
]);
const GRAPH_EDGE_PRIORITY: Record<string, number> = {
  test_for: 100,
  imports_symbol: 95,
  reexports_symbol: 90,
  imports: 70,
  reexports: 65,
  script_entry: 40,
  calls: 110,
  extends: 85,
  implements: 85,
  binding_bridge: 88,
};
const GRAPH_CONFIDENCE_FACTOR: Record<string, number> = { static: 1, config: 0.88, heuristic: 0.7 };

interface ExpansionNode {
  id: string;
  node_type: "file" | "symbol" | "binding" | "script";
  path?: string;
  name?: string;
  symbol_kind?: string;
  line_start?: number;
  line_end?: number;
  exported?: boolean;
  stable_id?: string;
  identity_scope?: "current_snapshot" | "continuity_candidate";
  identity_confidence?: "current_snapshot" | "candidate";
  qualified_name?: string | null;
  signature?: string | null;
  content_fingerprint?: string | null;
  parser_version?: string | null;
  parent_id?: string | null;
  relations?: Array<{ type: string; target_name: string; evidence: string }>;
  category?: string;
  byte_size?: number;
}

interface ExpansionEdge {
  source_id: string;
  target_id: string;
  type: string;
  evidence: string;
  confidence: string;
  direction: "outgoing" | "incoming";
}

interface ExpansionState {
  id: string;
  depth: number;
  score: number;
  chain: ExpansionEdge[];
}

function graphInteger(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
    throw new CodebaseMapError("CODEBASE_GRAPH_LIMIT_INVALID", `${field} must be an integer from ${min} through ${max}`, { field, min, max });
  }
  return Number(value);
}

function expansionPublicNode(node: ExpansionNode): Record<string, unknown> {
  return {
    node_id: node.id,
    node_type: node.node_type,
    ...(node.path === undefined ? {} : { path: node.path }),
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.symbol_kind === undefined ? {} : { symbol_kind: node.symbol_kind }),
    ...(node.line_start === undefined ? {} : { line_start: node.line_start }),
    ...(node.line_end === undefined ? {} : { line_end: node.line_end }),
    ...(node.exported === undefined ? {} : { exported: node.exported }),
    ...(node.stable_id === undefined ? {} : { stable_id: node.stable_id }),
    ...(node.identity_scope === undefined ? {} : { identity_scope: node.identity_scope }),
    ...(node.identity_confidence === undefined ? {} : { identity_confidence: node.identity_confidence }),
    ...(node.qualified_name === undefined ? {} : { qualified_name: node.qualified_name }),
    ...(node.signature === undefined ? {} : { signature: node.signature }),
    ...(node.content_fingerprint === undefined ? {} : { content_fingerprint: node.content_fingerprint }),
    ...(node.parser_version === undefined ? {} : { parser_version: node.parser_version }),
    ...(node.parent_id === undefined ? {} : { parent_id: node.parent_id }),
    ...(node.relations === undefined ? {} : { relations: node.relations }),
    ...(node.category === undefined ? {} : { category: node.category }),
    ...(node.byte_size === undefined ? {} : { byte_size: node.byte_size }),
  };
}

function graphReason(edgeType: string, direction: string, confidence: string): string {
  const relation = edgeType === "calls" ? "static call edge" : edgeType === "test_for" ? "related test" : edgeType === "imports_symbol" || edgeType === "reexports_symbol"
    ? "named static symbol binding" : edgeType === "binding_bridge" ? "import binding bridge" : edgeType === "script_entry"
      ? "configured script entry" : "static file relationship";
  const directionText = direction === "incoming" ? "incoming" : "outgoing";
  const certainty = confidence === "heuristic" ? "heuristic" : confidence;
  return `${relation} (${directionText}, ${certainty}); static metadata does not prove runtime execution`;
}

function graphEdgeScore(edge: ExpansionEdge, depth: number): number {
  const priority = GRAPH_EDGE_PRIORITY[edge.type] ?? 0;
  const confidence = GRAPH_CONFIDENCE_FACTOR[edge.confidence] ?? 0.5;
  const direction = edge.direction === "outgoing" ? 1 : 0.96;
  return (priority * confidence * direction) / Math.max(1, depth);
}

/**
 * Expand a bounded neighborhood of the existing Codebase Map index. The
 * traversal is deliberately metadata-only and deterministic: all candidates
 * come from map_edges (plus the documented import-binding bridge needed to
 * connect a file to an imports_symbol edge).
 */
export function expandCodebaseMap(root: string, options: CodebaseMapExpansionOptions = {}): CodebaseMapExpansionResult {
  const maxDepth = graphInteger(options.max_depth, "max_depth", 2, 0, 8);
  const maxNodes = graphInteger(options.max_nodes, "max_nodes", 12, 0, 100);
  const warnings: string[] = [];
  const requestedTypes = options.edge_types === undefined
    ? [...GRAPH_EDGE_TYPES]
    : [...new Set(options.edge_types.map((value) => String(value)))];
  const ignoredTypes = requestedTypes.filter((value) => !GRAPH_EDGE_TYPES.has(value as EdgeType));
  if (ignoredTypes.length > 0) warnings.push(`Unsupported edge types were ignored: ${ignoredTypes.sort().join(", ")}.`);
  const edgeTypes = requestedTypes.filter((value): value is EdgeType => GRAPH_EDGE_TYPES.has(value as EdgeType));
  const requestedDirections = options.directions === undefined ? ["outgoing", "incoming"] : [...new Set(options.directions)];
  const directions = requestedDirections.filter((value): value is "outgoing" | "incoming" => value === "outgoing" || value === "incoming");
  if (directions.length === 0) {
    warnings.push("No supported traversal direction was supplied; both directions were used.");
    directions.push("outgoing", "incoming");
  }
  const config = configFor(root, options.cacheDir);
  const db = openReadonly(config);
  try {
    const index = indexStatus(db);
    const freshness = options.freshness ?? String(index.freshness);
    const nodes = new Map<string, ExpansionNode>();
    const fileRows = db.prepare("SELECT path,category,byte_size FROM map_files ORDER BY path").all() as Array<{ path: string; category: string; byte_size: number }>;
    for (const row of fileRows) nodes.set(`file:${row.path}`, { id: `file:${row.path}`, node_type: "file", path: row.path, category: row.category, byte_size: Number(row.byte_size) });
    const hasMetadata = metadataAvailable(db);
    const identities = symbolIdentityMap(db);
    const symbolSelect = hasMetadata
      ? "id,path,name,kind,line_start,line_end,exported,parent_id,signature,qualified_name,content_fingerprint,parser_version"
      : "id,path,name,kind,line_start,line_end,exported,parent_id";
    const symbolRows = db.prepare(`SELECT ${symbolSelect} FROM map_symbols ORDER BY id`).all() as Array<{
      id: string; path: string; name: string; kind: string; line_start: number; line_end: number; exported: number;
      parent_id?: string | null; signature?: string | null; qualified_name?: string | null;
      content_fingerprint?: string | null; parser_version?: string | null;
    }>;
    const relationBySource = new Map<string, Array<{ type: string; target_name: string; evidence: string }>>();
    if (hasMetadata) {
      const relationRows = db.prepare(
        "SELECT source_id,type,target_name,evidence FROM map_symbol_relations ORDER BY source_id,type,target_name LIMIT 100000",
      ).all() as Array<{ source_id: string; type: string; target_name: string; evidence: string }>;
      for (const relation of relationRows) {
        const bucket = relationBySource.get(relation.source_id) ?? [];
        if (bucket.length < 20) bucket.push({ type: relation.type, target_name: relation.target_name, evidence: relation.evidence });
        relationBySource.set(relation.source_id, bucket);
      }
    }
    for (const row of symbolRows) {
      nodes.set(row.id, {
        id: row.id, node_type: "symbol", path: row.path, name: row.name, symbol_kind: row.kind,
        line_start: Number(row.line_start), line_end: Number(row.line_end), exported: Number(row.exported) === 1,
        ...(identities.get(row.id) ?? { stable_id: row.id, identity_scope: "current_snapshot", identity_confidence: "current_snapshot" }),
        parent_id: row.parent_id ?? null,
        qualified_name: hasMetadata ? row.qualified_name ?? null : null,
        signature: hasMetadata ? row.signature ?? null : null,
        content_fingerprint: hasMetadata ? row.content_fingerprint ?? null : null,
        parser_version: hasMetadata ? row.parser_version ?? null : null,
        relations: hasMetadata ? relationBySource.get(row.id) ?? [] : [],
      });
    }
    const bindingRows = db.prepare("SELECT id,source_path,local_name FROM map_import_bindings ORDER BY id").all() as Array<{ id: string; source_path: string; local_name: string }>;
    for (const row of bindingRows) nodes.set(row.id, { id: row.id, node_type: "binding", path: row.source_path, name: row.local_name });
    const scriptRows = db.prepare("SELECT package_path,name FROM map_scripts ORDER BY package_path,name,target_specifier").all() as Array<{ package_path: string; name: string }>;
    for (const row of scriptRows) {
      const id = `script:${row.package_path}:${row.name}`;
      nodes.set(id, { id, node_type: "script", path: row.package_path, name: row.name });
    }

    const adjacency = new Map<string, ExpansionEdge[]>();
    const addEdge = (edge: ExpansionEdge): void => {
      if (!nodes.has(edge.source_id) || !nodes.has(edge.target_id)) return;
      const bucket = adjacency.get(edge.source_id) ?? [];
      bucket.push(edge);
      adjacency.set(edge.source_id, bucket);
    };
    const edgeRows = db.prepare("SELECT source_id,target_id,type,evidence,confidence FROM map_edges ORDER BY source_id,target_id,type,evidence,confidence")
      .all() as Array<{ source_id: string; target_id: string; type: string; evidence: string; confidence: string }>;
    for (const row of edgeRows) {
      if (!edgeTypes.includes(row.type as EdgeType)) continue;
      if (directions.includes("outgoing")) addEdge({ ...row, direction: "outgoing" });
      if (directions.includes("incoming")) addEdge({ source_id: row.target_id, target_id: row.source_id, type: row.type, evidence: row.evidence, confidence: row.confidence, direction: "incoming" });
    }
    // map_edges intentionally stores binding -> symbol. This read-only bridge
    // exposes the existing map_import_bindings.source_path relationship so a
    // file or symbol seed can reach the same verified symbol edge.
    if (edgeTypes.includes("imports_symbol") || edgeTypes.includes("reexports_symbol")) {
      for (const row of bindingRows) {
        const sourceId = `file:${row.source_path}`;
        if (directions.includes("outgoing")) addEdge({ source_id: sourceId, target_id: row.id, type: "binding_bridge", evidence: "map_import_bindings.source_path", confidence: "static", direction: "outgoing" });
        if (directions.includes("incoming")) addEdge({ source_id: row.id, target_id: sourceId, type: "binding_bridge", evidence: "map_import_bindings.source_path", confidence: "static", direction: "incoming" });
      }
    }
    for (const bucket of adjacency.values()) {
      bucket.sort((a, b) => graphEdgeScore(b, 1) - graphEdgeScore(a, 1) || a.type.localeCompare(b.type) || a.target_id.localeCompare(b.target_id) || a.evidence.localeCompare(b.evidence) || a.direction.localeCompare(b.direction));
    }

    const seedIds = new Set<string>();
    const seedSources = new Map<string, string>();
    const seedPaths = [...new Set((options.seed_paths ?? []).map((value) => String(value).trim()).filter((value) => value !== ""))].slice(0, 64);
    for (const value of seedPaths) {
      if (value.includes("*") || value.includes("\0")) continue;
      let path: string;
      try { path = validateRelativePath(value); } catch { continue; }
      const id = `file:${path}`;
      if (!nodes.has(id)) continue;
      seedIds.add(id);
      seedSources.set(id, "direct_path");
    }
    const symbolInputs = (options.seed_symbols ?? []).slice(0, 64);
    const addSymbolSeed = (id: string, source: string): void => {
      if (!nodes.has(id) || nodes.get(id)?.node_type !== "symbol") return;
      seedIds.add(id);
      seedSources.set(id, source);
    };
    for (const input of symbolInputs) {
      const candidate = typeof input === "string" ? { id: input } : input;
      if (typeof candidate.id === "string" && candidate.id.trim() !== "") {
        addSymbolSeed(candidate.id.trim(), "direct_symbol");
        continue;
      }
      if (typeof candidate.path === "string" && typeof candidate.name === "string") {
        const row = symbolRows.find((item) => item.path === candidate.path && item.name.toLocaleLowerCase() === candidate.name!.toLocaleLowerCase());
        if (row !== undefined) addSymbolSeed(row.id, "direct_symbol");
        continue;
      }
      if (typeof candidate.name === "string" && candidate.name.trim() !== "") {
        for (const row of symbolRows.filter((item) => item.name.toLocaleLowerCase() === candidate.name!.trim().toLocaleLowerCase()).slice(0, 8)) addSymbolSeed(row.id, "direct_symbol_name");
      }
    }
    const seeds = [...seedIds].sort().map((id) => ({ ...expansionPublicNode(nodes.get(id)!), seed: true, source: seedSources.get(id) ?? "direct" }));
    if (seedIds.size === 0) warnings.push("No indexed direct seeds were available; graph expansion returned no additional nodes.");

    const queue: ExpansionState[] = [...seedIds].sort().map((id) => ({ id, depth: 0, score: 1000, chain: [] }));
    const bestState = new Map<string, number>();
    const candidates = new Map<string, Record<string, unknown>>();
    const stateLimit = Math.max(64, Math.min(4096, (seedIds.size + maxNodes + 1) * 32));
    let traversedStates = 0;
    const enqueue = (state: ExpansionState): void => {
      queue.push(state);
      queue.sort((a, b) => b.score - a.score || a.depth - b.depth || a.id.localeCompare(b.id) || JSON.stringify(a.chain).localeCompare(JSON.stringify(b.chain)));
    };
    while (queue.length > 0 && traversedStates < stateLimit && maxDepth > 0 && maxNodes > 0) {
      const state = queue.shift()!;
      const previous = bestState.get(state.id);
      if (previous !== undefined && previous >= state.score) continue;
      bestState.set(state.id, state.score);
      traversedStates += 1;
      if (state.depth >= maxDepth) continue;
      for (const edge of adjacency.get(state.id) ?? []) {
        const nextDepth = state.depth + 1;
        const nextScore = state.score + graphEdgeScore(edge, nextDepth);
        const chain = [...state.chain, edge];
        const existingState = bestState.get(edge.target_id);
        if (existingState !== undefined && existingState >= nextScore) continue;
        const target = nodes.get(edge.target_id);
        if (target === undefined) continue;
        if (!seedIds.has(edge.target_id) && (target.node_type === "file" || target.node_type === "symbol")) {
          const publicNode = expansionPublicNode(target);
          const estimatedBytes = Buffer.byteLength(JSON.stringify(publicNode), "utf8");
          const existing = candidates.get(edge.target_id);
          if (existing === undefined || Number(existing.score ?? -Infinity) < nextScore) {
            candidates.set(edge.target_id, {
              ...publicNode,
              depth: nextDepth,
              score: Number(nextScore.toFixed(6)),
              provenance: {
                source: "codebase_map",
                freshness,
                depth: nextDepth,
                edge_type: edge.type,
                direction: edge.direction,
                confidence: edge.confidence,
                evidence: edge.evidence,
                reason: graphReason(edge.type, edge.direction, edge.confidence),
                chain: chain.map((item) => ({ source_id: item.source_id, target_id: item.target_id, type: item.type, direction: item.direction, evidence: item.evidence, confidence: item.confidence })),
                estimated_bytes: estimatedBytes,
              },
            });
          }
        }
        if (nextDepth < maxDepth || target.node_type === "binding" || target.node_type === "script") enqueue({ id: edge.target_id, depth: nextDepth, score: nextScore, chain });
      }
    }
    if (traversedStates >= stateLimit && queue.length > 0) warnings.push("Traversal state limit was reached; the result is bounded and may omit lower-priority paths.");
    const ordered = [...candidates.values()].sort((a, b) => Number(b.score) - Number(a.score) || Number(a.depth) - Number(b.depth) || String(a.node_id).localeCompare(String(b.node_id)));
    const resultNodes = ordered.slice(0, maxNodes);
    const omitted = Math.max(0, ordered.length - resultNodes.length);
    return {
      operation: "graph_expansion",
      index,
      freshness,
      seeds,
      nodes: resultNodes,
      limits: { max_depth: maxDepth, max_nodes: maxNodes, returned_nodes: resultNodes.length, omitted_nodes: omitted, traversed_states: traversedStates, state_limit: stateLimit, edge_types: edgeTypes, directions },
      warnings,
    };
  } finally { db.close(); }
}

export function searchCodebaseMap(root: string, query: string, options: { cacheDir?: string; limit?: number } = {}): Record<string, unknown> {
  if (typeof query !== "string" || query.trim() === "" || query.length > MAX_QUERY_LENGTH) {
    throw new CodebaseMapError("CODEBASE_QUERY_INVALID", "search requires a non-empty query up to " + MAX_QUERY_LENGTH + " characters");
  }
  const limit = resultLimit(options.limit);
  const tokens = queryTokens(query);
  if (tokens.length === 0) throw new CodebaseMapError("CODEBASE_QUERY_INVALID", "search query must contain letters or numbers");
  const config = configFor(root, options.cacheDir);
  const db = openReadonly(config);
  try {
    const match = tokens.map((item) => "\"" + item.replace(/"/g, "\"\"") + "\"").join(" OR ");
    const rows = db.prepare(
      "SELECT entity_id,entity_type,path,label,content,bm25(map_search) AS rank FROM map_search " +
      "WHERE map_search MATCH ? ORDER BY rank LIMIT ?",
    ).all(match, Math.min(200, limit * 8)) as Array<{
      entity_id: string; entity_type: "file" | "symbol"; path: string; label: string; content: string; rank: number;
    }>;
    const lower = query.trim().toLowerCase().replace(/\\/g, "/");
    const results: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const exactName = row.entity_type === "symbol" && row.label.toLowerCase() === lower;
      const exactPath = row.path.toLowerCase() === lower;
      const matched = tokens.filter((item) => row.content.toLowerCase().includes(item)).length;
      const requiredMatches = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.75));
      if (!exactName && !exactPath && matched < requiredMatches) continue;
      const score = (exactName ? 10_000 : 0) + (exactPath ? 8_000 : 0) + matched * 100 + Math.max(0, Math.round(-Number(row.rank) * 10));
      if (row.entity_type === "symbol") {
        const symbol = db.prepare("SELECT name,kind,line_start,line_end,exported FROM map_symbols WHERE id=?").get(row.entity_id) as Record<string, unknown> | undefined;
        if (symbol === undefined) continue;
        const declarationText = (row.path + " " + row.label + " " + String(symbol["kind"])
          + (Number(symbol["exported"]) === 1 ? " exported" : "")).toLowerCase();
        const documentationMatched = tokens.some((item) => row.content.toLowerCase().includes(item) && !declarationText.includes(item));
        results.push({
          type: "symbol", path: row.path, name: symbol["name"], symbol_kind: symbol["kind"],
          line_start: Number(symbol["line_start"]), line_end: Number(symbol["line_end"]),
          exported: Number(symbol["exported"]) === 1, score, evidence: "static_declaration",
          match_basis: exactName ? "exact_declaration" : exactPath ? "exact_path"
            : documentationMatched ? "adjacent_jsdoc_terms" : "indexed_path_or_declaration_terms",
          related_tests: relatedTests(db, row.path).slice(0, 5),
        });
      } else {
        const file = db.prepare("SELECT category FROM map_files WHERE path=?").get(row.path) as { category?: unknown } | undefined;
        results.push({
          type: "file", path: row.path, category: file?.category ?? "unknown", score,
          evidence: "indexed_file_path", match_basis: exactPath ? "exact_path" : "indexed_file_path_terms",
        });
      }
    }
    results.sort((a, b) => Number(b["score"]) - Number(a["score"]) || String(a["path"]).localeCompare(String(b["path"])) || String(a["name"] ?? "").localeCompare(String(b["name"] ?? "")));
    return {
      operation: "search", index: indexStatus(db), results: results.slice(0, limit),
      limits: { requested: limit, returned: Math.min(results.length, limit), maximum: MAX_RESULT_LIMIT },
      limitations: [
        "Search uses indexed paths, declaration names and kinds, plus bounded terms from adjacent JSDoc after the common-credential redactor. JSDoc matches are labeled as hints; bodies and comment text are not returned or stored verbatim.",
        "No call graph is inferred; a declaration or import does not prove runtime execution.",
      ],
    };
  } finally { db.close(); }
}

function validateRelativePath(value: string): string {
  if (typeof value !== "string" || value.trim() === "" || isAbsolute(value) || value.includes("\0")) {
    throw new CodebaseMapError("CODEBASE_PATH_INVALID", "path must be a non-empty relative path inside the selected root");
  }
  const normalized = normalizeRelative(value.trim()).replace(/\/+/g, "/");
  if (normalized.split("/").some((part) => part === "" || part === "..")) {
    throw new CodebaseMapError("CODEBASE_PATH_INVALID", "path must not escape the selected root");
  }
  return normalized;
}

interface SymbolIdentity {
  stable_id: string;
  identity_scope: "current_snapshot" | "continuity_candidate";
  identity_confidence: "current_snapshot" | "candidate";
}

function symbolIdentityFor(db: DatabaseSync, id: string): SymbolIdentity {
  const current: SymbolIdentity = { stable_id: id, identity_scope: "current_snapshot", identity_confidence: "current_snapshot" };
  if (id === "" || !historyAvailable(db)) return current;
  let cursor = id;
  let anchor = id;
  const seen = new Set<string>([id]);
  for (let depth = 0; depth < 16; depth += 1) {
    const previous = db.prepare(
      "SELECT DISTINCT previous_id FROM map_symbol_history WHERE current_id=? AND confidence='candidate' ORDER BY previous_id LIMIT 2",
    ).all(cursor) as Array<{ previous_id?: string }>;
    if (previous.length !== 1 || typeof previous[0]?.previous_id !== "string" || previous[0].previous_id === "") break;
    const previousId = previous[0].previous_id;
    const successors = db.prepare(
      "SELECT DISTINCT current_id FROM map_symbol_history WHERE previous_id=? AND confidence='candidate' ORDER BY current_id LIMIT 2",
    ).all(previousId) as Array<{ current_id?: string }>;
    // A fork means the previous declaration cannot be used as a durable
    // identity anchor for either branch.
    if (successors.length !== 1 || successors[0]?.current_id !== cursor || seen.has(previousId)) return current;
    anchor = previousId;
    cursor = previousId;
    seen.add(previousId);
  }
  return anchor === id
    ? current
    : { stable_id: anchor, identity_scope: "continuity_candidate", identity_confidence: "candidate" };
}

function symbolIdentityMap(db: DatabaseSync): Map<string, SymbolIdentity> {
  const result = new Map<string, SymbolIdentity>();
  if (!historyAvailable(db)) return result;
  const rows = db.prepare(
    "SELECT previous_id,current_id FROM map_symbol_history WHERE confidence='candidate' ORDER BY previous_id,current_id LIMIT 100000",
  ).all() as Array<{ previous_id?: string; current_id?: string }>;
  const incoming = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  for (const row of rows) {
    if (typeof row.previous_id !== "string" || typeof row.current_id !== "string" || row.previous_id === "" || row.current_id === "") continue;
    const inBucket = incoming.get(row.current_id) ?? new Set<string>();
    inBucket.add(row.previous_id);
    incoming.set(row.current_id, inBucket);
    const outBucket = outgoing.get(row.previous_id) ?? new Set<string>();
    outBucket.add(row.current_id);
    outgoing.set(row.previous_id, outBucket);
  }
  const currentIds = new Set([...incoming.keys(), ...outgoing.keys()]);
  for (const id of currentIds) {
    let cursor = id;
    let anchor = id;
    const seen = new Set<string>([id]);
    let valid = true;
    for (let depth = 0; depth < 16; depth += 1) {
      const previous = [...(incoming.get(cursor) ?? [])];
      if (previous.length === 0) break;
      if (previous.length !== 1) { valid = false; break; }
      const previousId = previous[0]!;
      const successors = [...(outgoing.get(previousId) ?? [])];
      if (successors.length !== 1 || successors[0] !== cursor || seen.has(previousId)) { valid = false; break; }
      anchor = previousId;
      cursor = previousId;
      seen.add(previousId);
    }
    if (valid && anchor !== id) result.set(id, { stable_id: anchor, identity_scope: "continuity_candidate", identity_confidence: "candidate" });
  }
  return result;
}

/**
 * Return bounded, source-free metadata for one indexed symbol. A continuity
 * candidate is exposed as an advisory stable anchor only when the history has
 * one unambiguous predecessor at every step; otherwise the current snapshot
 * ID remains authoritative.
 */
function metadataAvailable(db: DatabaseSync): boolean {
  return readMeta(db, "schema_version") === String(CODEBASE_MAP_SCHEMA_VERSION);
}

function historyAvailable(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='map_symbol_history'").get() as { present?: number } | undefined;
  return row?.present === 1;
}

function symbolMetadata(db: DatabaseSync, row: Record<string, unknown>, relationLimit: number): Record<string, unknown> {
  const id = String(row["id"] ?? "");
  const relations = !metadataAvailable(db) || id === "" ? [] : db.prepare(
    "SELECT type,target_name,evidence FROM map_symbol_relations WHERE source_id=? ORDER BY type,target_name LIMIT ?",
  ).all(id, Math.max(1, Math.min(20, relationLimit))) as Array<Record<string, unknown>>;
  const continuity = !historyAvailable(db) || id === "" ? [] : db.prepare(
    "SELECT previous_id,previous_path,previous_name,continuity,confidence,evidence,source_revision FROM map_symbol_history WHERE current_id=? ORDER BY source_revision DESC LIMIT ?",
  ).all(id, Math.max(1, Math.min(10, relationLimit))) as Array<Record<string, unknown>>;
  const identity = symbolIdentityFor(db, id);
  return {
    id,
    ...identity,
    name: row["name"],
    kind: row["kind"],
    symbol_kind: row["kind"],
    line_start: Number(row["line_start"]),
    line_end: Number(row["line_end"]),
    exported: Number(row["exported"]) === 1,
    parent_id: row["parent_id"] ?? null,
    qualified_name: metadataAvailable(db) ? row["qualified_name"] ?? null : null,
    signature: metadataAvailable(db) ? row["signature"] ?? null : null,
    content_fingerprint: metadataAvailable(db) ? row["content_fingerprint"] ?? null : null,
    parser_version: metadataAvailable(db) ? row["parser_version"] ?? null : null,
    relations: relations.map((item) => ({ type: item["type"], target_name: item["target_name"], evidence: item["evidence"] })),
    continuity: continuity.map((item) => ({
      previous_id: item["previous_id"], previous_path: item["previous_path"], previous_name: item["previous_name"],
      relation: item["continuity"], confidence: item["confidence"], evidence: item["evidence"], source_revision: item["source_revision"],
    })),
  };
}

export function getCodebaseFile(root: string, path: string, options: { cacheDir?: string; limit?: number } = {}): Record<string, unknown> {
  const relativePath = validateRelativePath(path);
  const limit = resultLimit(options.limit);
  const config = configFor(root, options.cacheDir);
  const db = openReadonly(config);
  try {
    const file = db.prepare("SELECT path,category,extension,byte_size,parse_status FROM map_files WHERE path=?").get(relativePath) as Record<string, unknown> | undefined;
    if (file === undefined) throw new CodebaseMapError("CODEBASE_FILE_NOT_FOUND", "the requested relative path is not present in this codebase map");
    const symbolSelect = metadataAvailable(db)
      ? "id,name,kind,line_start,line_end,exported,parent_id,signature,qualified_name,content_fingerprint,parser_version"
      : "id,name,kind,line_start,line_end,exported,parent_id";
    const symbolRows = db.prepare(`SELECT ${symbolSelect} FROM map_symbols WHERE path=? ORDER BY line_start,line_end,kind,name,id LIMIT ?`)
      .all(relativePath, limit + 1) as Array<Record<string, unknown>>;
    const importRows = db.prepare("SELECT specifier,relation FROM map_imports WHERE source_path=? ORDER BY relation,specifier LIMIT ?")
      .all(relativePath, limit + 1) as Array<Record<string, unknown>>;
    const importedSymbolRows = importedSymbols(db, relativePath, limit + 1);
    const outgoingRows = related(db, relativePath, { types: ["imports", "reexports"], direction: "outgoing", limit: limit + 1 });
    const dependentRows = related(db, relativePath, { types: ["imports", "reexports"], direction: "incoming", limit: limit + 1 });
    const testRows = relatedTests(db, relativePath, limit + 1);
    const entryRows = entryPoints(db, relativePath, limit + 1);
    const symbols = symbolRows.slice(0, limit);
    const imports = importRows.slice(0, limit);
    const importsAndReexports = outgoingRows.slice(0, limit);
    const dependents = dependentRows.slice(0, limit);
    const tests = testRows.slice(0, limit);
    const entries = entryRows.slice(0, limit);
    const resolvedSymbols = importedSymbolRows.slice(0, limit);
    const collections = {
      symbols: { returned: symbols.length, truncated: symbolRows.length > limit },
      imports: { returned: imports.length, truncated: importRows.length > limit },
      imports_and_reexports: { returned: importsAndReexports.length, truncated: outgoingRows.length > limit },
      dependents: { returned: dependents.length, truncated: dependentRows.length > limit },
      related_tests: { returned: tests.length, truncated: testRows.length > limit },
      imported_symbols: { returned: resolvedSymbols.length, truncated: importedSymbolRows.length > limit },
      entry_points: { returned: entries.length, truncated: entryRows.length > limit },
    };
    const truncated = Object.values(collections).some((item) => item.truncated);
    return {
      operation: "file", index: indexStatus(db),
      limits: { requested: limit, maximum: MAX_RESULT_LIMIT, truncated, collections },
      file: {
        path: relativePath, category: file["category"], extension: file["extension"],
        byte_size: Number(file["byte_size"]), parse_status: file["parse_status"],
        symbols: symbols.map((item) => symbolMetadata(db, item, limit)),
        imports,
        relations: {
          imports_and_reexports: importsAndReexports,
          dependents,
          related_tests: tests,
          imported_symbols: resolvedSymbols,
          entry_points: entries,
        },
      },
      limitations: ["This response contains indexed metadata only; inspect the source file before changing its behavior."],
    };
  } finally { db.close(); }
}

export function findCodebaseSymbol(root: string, name: string, options: { cacheDir?: string; limit?: number } = {}): Record<string, unknown> {
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_QUERY_LENGTH) {
    throw new CodebaseMapError("CODEBASE_SYMBOL_INVALID", "symbol requires a non-empty name up to " + MAX_QUERY_LENGTH + " characters");
  }
  const limit = resultLimit(options.limit);
  const db = openReadonly(configFor(root, options.cacheDir));
  try {
    const symbolSelect = metadataAvailable(db)
      ? "id,path,name,kind,line_start,line_end,exported,parent_id,signature,qualified_name,content_fingerprint,parser_version"
      : "id,path,name,kind,line_start,line_end,exported,parent_id";
    const rows = db.prepare(
      `SELECT ${symbolSelect} FROM map_symbols ` +
      "WHERE name=? COLLATE NOCASE ORDER BY CASE WHEN name=? THEN 0 ELSE 1 END,path,line_start,kind LIMIT ?",
    ).all(name.trim(), name.trim(), limit) as Array<Record<string, unknown>>;
    return {
      operation: "symbol", index: indexStatus(db),
      results: rows.map((row) => ({
        path: row["path"],
        ...symbolMetadata(db, row, Math.min(limit, 20)),
        related_tests: relatedTests(db, String(row["path"])).slice(0, 5),
      })),
      limits: { requested: limit, returned: rows.length, maximum: MAX_RESULT_LIMIT },
      limitations: ["Only supported static declarations are indexed; overloads and generated declarations may be partial."],
    };
  } finally { db.close(); }
}

export function findCodebaseRelatedTests(
  root: string, target: { path?: string; symbol?: string }, options: { cacheDir?: string; limit?: number } = {},
): Record<string, unknown> {
  const hasPath = target.path !== undefined;
  const hasSymbol = target.symbol !== undefined;
  if (hasPath === hasSymbol) throw new CodebaseMapError("CODEBASE_TARGET_REQUIRED", "related_tests requires exactly one of path or symbol");
  const limit = resultLimit(options.limit);
  const db = openReadonly(configFor(root, options.cacheDir));
  try {
    const paths = new Set<string>();
    if (hasPath) {
      const path = validateRelativePath(target.path!);
      if (db.prepare("SELECT 1 FROM map_files WHERE path=?").get(path) === undefined) {
        throw new CodebaseMapError("CODEBASE_FILE_NOT_FOUND", "the requested relative path is not present in this codebase map");
      }
      paths.add(path);
    } else {
      const rows = db.prepare("SELECT DISTINCT path FROM map_symbols WHERE name=? COLLATE NOCASE ORDER BY path LIMIT ?")
        .all(target.symbol!.trim(), limit) as Array<{ path: string }>;
      for (const row of rows) paths.add(row.path);
    }
    const unique = new Map<string, Record<string, unknown>>();
    for (const path of paths) {
      for (const item of relatedTests(db, path)) unique.set(path + "|" + String(item["path"]), { source_path: path, ...item });
    }
    return {
      operation: "related_tests", index: indexStatus(db),
      target: hasPath ? { path: [...paths][0] ?? target.path } : { symbol: target.symbol },
      results: [...unique.values()].slice(0, limit),
      limits: { requested: limit, returned: Math.min(unique.size, limit), maximum: MAX_RESULT_LIMIT },
      limitations: ["Filename-based test associations are heuristic; static test imports are marked separately."],
    };
  } finally { db.close(); }
}

function impactInteger(value: number | undefined, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CodebaseMapError("CODEBASE_IMPACT_LIMIT_INVALID", `${field} must be an integer from ${min} through ${max}`, { field, min, max });
  }
  return value;
}

interface ImpactSymbolRow {
  id: string; path: string; name: string; kind: string; line_start: number; line_end: number; exported: number; parent_id: string | null;
  signature?: string | null; qualified_name?: string | null; content_fingerprint?: string | null; parser_version?: string | null;
}

interface ImpactCallRow {
  call_id: string;
  source_id: string; target_id: string; evidence: string; confidence: string; call_line: number;
  callee_name: string; qualifier: string | null; language: string; resolution: CallResolution;
}

function impactNode(db: DatabaseSync, id: string): Record<string, unknown> {
  if (id.startsWith("sym:")) {
    const symbolSelect = metadataAvailable(db)
      ? "id,path,name,kind,line_start,line_end,exported,parent_id,signature,qualified_name,content_fingerprint,parser_version"
      : "id,path,name,kind,line_start,line_end,exported,parent_id";
    const row = db.prepare(`SELECT ${symbolSelect} FROM map_symbols WHERE id=?`).get(id) as ImpactSymbolRow | undefined;
    if (row !== undefined) return { node_id: row.id, node_type: "symbol", path: row.path, ...symbolMetadata(db, row as unknown as Record<string, unknown>, 20) };
  }
  if (id.startsWith("file:")) {
    const path = id.slice("file:".length);
    const row = db.prepare("SELECT path,category FROM map_files WHERE path=?").get(path) as { path?: string; category?: string } | undefined;
    if (row !== undefined) return { node_id: id, node_type: "file", path: row.path, category: row.category };
  }
  return { node_id: id, node_type: "unknown" };
}

function impactCallRows(db: DatabaseSync, targetId: string): ImpactCallRow[] {
  return db.prepare(
    "SELECT c.id AS call_id,c.source_id,c.target_id,c.evidence,c.confidence,c.call_line,c.callee_name,c.qualifier,c.language,c.resolution " +
    "FROM map_calls c WHERE c.target_id=? AND c.resolution='confirmed' " +
    "AND EXISTS (SELECT 1 FROM map_edges e WHERE e.source_id=c.source_id AND e.target_id=c.target_id AND e.type='calls') " +
    "ORDER BY c.call_line,c.source_id,c.id",
  ).all(targetId) as ImpactCallRow[];
}

function impactTestRows(db: DatabaseSync, path: string, limit: number): Array<Record<string, unknown>> {
  return db.prepare(
    "SELECT e.target_id AS test_id,substr(e.target_id,6) AS test_path,evidence,confidence " +
    "FROM map_edges e WHERE e.source_id=? AND e.type='test_for' ORDER BY confidence,e.target_id LIMIT ?",
  ).all("file:" + path, limit) as Array<Record<string, unknown>>;
}

function impactModuleRows(db: DatabaseSync, path: string, limit: number): Array<Record<string, unknown>> {
  return db.prepare(
    "SELECT CASE WHEN e.source_id=? THEN substr(e.target_id,6) ELSE substr(e.source_id,6) END AS path, " +
    "CASE WHEN e.source_id=? THEN 'outgoing' ELSE 'incoming' END AS direction,e.type,e.evidence,e.confidence " +
    "FROM map_edges e WHERE (e.source_id=? OR e.target_id=?) AND e.type IN ('imports','reexports') ORDER BY direction,e.type,path LIMIT ?",
  ).all("file:" + path, "file:" + path, "file:" + path, "file:" + path, limit) as Array<Record<string, unknown>>;
}

function impactCandidateRows(db: DatabaseSync, names: string[], limit: number): Array<Record<string, unknown>> {
  if (names.length === 0) return [];
  const placeholders = names.map(() => "?").join(",");
  return db.prepare(
    `SELECT source_id,source_path,callee_name,qualifier,call_line,language,resolution,evidence,confidence ` +
    `FROM map_calls WHERE resolution <> 'confirmed' AND callee_name IN (${placeholders}) ORDER BY call_line,source_path,callee_name LIMIT ?`,
  ).all(...names, limit) as Array<Record<string, unknown>>;
}

/**
 * Analyze incoming static call edges for one symbol or all callable symbols in
 * a file. This is intentionally an impact query, not a runtime dependency
 * claim: only confirmed map_edges(type='calls') drive the traversal, while
 * candidate/unresolved observations are returned separately.
 */
export function analyzeCodebaseImpact(
  root: string,
  target: { path?: string; symbol?: string },
  options: CodebaseImpactOptions = {},
): CodebaseImpactResult {
  const hasPath = target.path !== undefined;
  const hasSymbol = target.symbol !== undefined;
  if (hasPath === hasSymbol) throw new CodebaseMapError("CODEBASE_TARGET_REQUIRED", "impact requires exactly one of path or symbol");
  const mode = options.mode ?? "impact";
  if (mode !== "direct" && mode !== "impact") throw new CodebaseMapError("CODEBASE_IMPACT_MODE_INVALID", "impact mode must be direct or impact");
  const maxDepth = impactInteger(options.max_depth, "max_depth", DEFAULT_IMPACT_DEPTH, 0, MAX_IMPACT_DEPTH);
  const maxResults = impactInteger(options.max_results, "max_results", DEFAULT_IMPACT_RESULTS, 1, MAX_IMPACT_RESULTS);
  const includeCandidates = options.include_candidates !== false;
  const allowedEdgeTypes = new Set(["calls", "imports", "test_for", "candidates"]);
  const invalidEdgeTypes = (options.edge_types ?? []).filter((item) => !allowedEdgeTypes.has(item));
  if (invalidEdgeTypes.length > 0) {
    throw new CodebaseMapError("CODEBASE_IMPACT_EDGE_TYPES_INVALID", "edge_types contains unsupported values", {
      invalid: invalidEdgeTypes, allowed: [...allowedEdgeTypes],
    });
  }
  const includeCalls = options.edge_types === undefined || options.edge_types.includes("calls");
  const config = configFor(root, options.cacheDir);
  const db = openReadonly(config);
  try {
    const index = indexStatus(db);
    const warnings: string[] = [];
    let freshnessVerified = false;
    let targetSelectionTotal = 0;
    let targetSelectionTruncated = false;
    if (options.verify_freshness === true) {
      const check = freshnessCheck(config, db);
      freshnessVerified = check.freshness === "current_at_check";
      if (!freshnessVerified) warnings.push(`Index freshness is ${String(check.freshness)}; refresh before relying on impact completeness.`);
    } else {
      warnings.push("Impact uses the map as of its last refresh; call stats with verify_freshness or refresh before editing.");
    }
    const targetRows: ImpactSymbolRow[] = [];
    let targetDescriptor: Record<string, unknown>;
    if (hasPath) {
      const path = validateRelativePath(target.path!);
      const file = db.prepare("SELECT path,category FROM map_files WHERE path=?").get(path) as { path?: string; category?: string } | undefined;
      if (file === undefined) throw new CodebaseMapError("CODEBASE_FILE_NOT_FOUND", "the requested relative path is not present in this codebase map");
      targetSelectionTotal = Number((db.prepare(
        "SELECT count(*) AS count FROM map_symbols WHERE path=? AND kind IN ('function','method','variable','class')",
      ).get(path) as { count: number }).count);
      targetRows.push(...db.prepare(
        "SELECT id,path,name,kind,line_start,line_end,exported,parent_id FROM map_symbols WHERE path=? AND kind IN ('function','method','variable','class') ORDER BY exported DESC,line_start,name LIMIT ?",
      ).all(path, maxResults) as ImpactSymbolRow[]);
      targetSelectionTruncated = targetSelectionTotal > targetRows.length;
      targetDescriptor = { kind: "file", path, category: file.category, symbol_count: targetRows.length };
      if (targetRows.length === 0) warnings.push("The file has no indexed callable symbols; only file-level module and test relations can be reported.");
    } else {
      const symbol = target.symbol!.trim();
      if (symbol.startsWith("sym:")) {
        const row = db.prepare("SELECT id,path,name,kind,line_start,line_end,exported,parent_id FROM map_symbols WHERE id=?").get(symbol) as ImpactSymbolRow | undefined;
        if (row !== undefined) targetRows.push(row);
        targetSelectionTotal = targetRows.length;
      } else {
        targetSelectionTotal = Number((db.prepare("SELECT count(*) AS count FROM map_symbols WHERE name=? COLLATE NOCASE").get(symbol) as { count: number }).count);
        targetRows.push(...db.prepare(
          "SELECT id,path,name,kind,line_start,line_end,exported,parent_id FROM map_symbols WHERE name=? COLLATE NOCASE ORDER BY path,line_start,kind LIMIT ?",
        ).all(symbol, maxResults) as ImpactSymbolRow[]);
        targetSelectionTruncated = targetSelectionTotal > targetRows.length;
      }
      if (targetRows.length === 0) throw new CodebaseMapError("CODEBASE_SYMBOL_NOT_FOUND", "the requested symbol is not present in this codebase map");
      if (targetRows.length > 1) warnings.push("The symbol name resolves to multiple declarations; each declaration has a separate analysis.");
      targetDescriptor = { kind: "symbol", query: symbol, matches: targetRows.length, total_matches: targetSelectionTotal, truncated: targetSelectionTruncated };
    }
    if (targetSelectionTruncated) warnings.push(`Target selection was limited to ${maxResults} results; impact is incomplete for omitted declarations.`);
    if (hasPath) targetDescriptor = { ...targetDescriptor, total_symbols: targetSelectionTotal, truncated: targetSelectionTruncated };
    const analyses: Array<Record<string, unknown>> = [];
    for (const targetRow of targetRows) {
      const targetId = targetRow.id;
      const directCallers: Array<Record<string, unknown>> = [];
      const transitiveCallers: Array<Record<string, unknown>> = [];
      const queue: Array<{ id: string; depth: number; chain: string[] }> = [{ id: targetId, depth: 0, chain: [targetId] }];
      const visited = new Set<string>([targetId]);
      const callerPaths = new Set<string>([targetRow.path]);
      while (includeCalls && queue.length > 0) {
        const state = queue.shift()!;
        if (state.depth >= maxDepth || mode === "direct" && state.depth >= 1) continue;
        for (const row of impactCallRows(db, state.id)) {
          const nextDepth = state.depth + 1;
          const node = {
            ...impactNode(db, row.source_id),
            relation: nextDepth === 1 ? "direct_caller" : "transitive_caller",
            depth: nextDepth,
            confidence: row.confidence,
            evidence: row.evidence,
            call_line: Number(row.call_line),
            callee_name: row.callee_name,
            qualifier: row.qualifier,
            language: row.language,
            chain: [...state.chain, row.source_id],
          };
          const bucket = nextDepth === 1 ? directCallers : transitiveCallers;
          if (!bucket.some((item) => item.node_id === row.source_id)) bucket.push(node);
          const nodePath = typeof node.path === "string" ? node.path : undefined;
          if (nodePath !== undefined) callerPaths.add(nodePath);
          if (!visited.has(row.source_id) && nextDepth < maxDepth) {
            visited.add(row.source_id);
            queue.push({ id: row.source_id, depth: nextDepth, chain: [...state.chain, row.source_id] });
          }
        }
      }
      const allCallers = [...directCallers, ...transitiveCallers];
      const moduleRows: Array<Record<string, unknown>> = [];
      const testRows: Array<Record<string, unknown>> = [];
      for (const path of callerPaths) {
        if (options.edge_types === undefined || options.edge_types.includes("imports")) {
          for (const item of impactModuleRows(db, path, maxResults)) moduleRows.push({ source_path: path, ...item });
        }
        if (options.edge_types === undefined || options.edge_types.includes("test_for")) {
          for (const item of impactTestRows(db, path, maxResults)) testRows.push({ source_path: path, ...item, relation: "related_test" });
        }
      }
      const names = [targetRow.name];
      const candidates = includeCandidates && (options.edge_types === undefined || options.edge_types.includes("candidates"))
        ? impactCandidateRows(db, names, maxResults).map((item) => ({ ...item, relation: item.resolution === "candidate" ? "candidate_call" : "unresolved_call" })) : [];
      if (candidates.length > 0) warnings.push(`Candidate or unresolved calls share the target name ${targetRow.name}; they are not included in confirmed traversal.`);
      analyses.push({
        target: impactNode(db, targetId),
        direct_callers: directCallers.slice(0, maxResults),
        transitive_callers: transitiveCallers.slice(0, maxResults),
        related_modules: [...new Map(moduleRows.map((item) => [String(item.path) + "|" + String(item.source_path) + "|" + String(item.direction), item])).values()].slice(0, maxResults),
        related_tests: [...new Map(testRows.map((item) => [String(item.source_path) + "|" + String(item.test_path), item])).values()].slice(0, maxResults),
        candidates,
        limits: { max_depth: maxDepth, max_results: maxResults, mode, cycle_nodes_skipped: Math.max(0, visited.size - 1 - allCallers.length) },
        completeness: index.coverage === "complete_at_last_refresh" && index.freshness === "as_of_last_refresh"
          && (options.verify_freshness !== true || freshnessVerified) && !targetSelectionTruncated ? "bounded_static" : "inconclusive",
        limitations: [
          "Only confirmed static call edges drive direct and transitive impact.",
          "Dynamic dispatch, reflection, runtime registration, generated code and unindexed files are not complete.",
          "Related tests combine static import evidence with separately marked filename heuristics.",
        ],
      });
    }
    return {
      operation: "impact", index, target: targetDescriptor, analyses,
      limits: { max_depth: maxDepth, max_results: maxResults, mode, include_candidates: includeCandidates, target_total: targetSelectionTotal, target_truncated: targetSelectionTruncated },
      warnings,
      limitations: ["Impact is a bounded static approximation; it is not a proof of all runtime dependents."],
    };
  } finally { db.close(); }
}

export function codebaseMapCachePath(root: string, cacheDir?: string): string {
  return configFor(root, cacheDir).indexPath;
}

export function resolveCodebaseMapRoot(provided: unknown, env: Record<string, string | undefined> = process.env): string {
  if (provided !== undefined && provided !== null) {
    if (typeof provided !== "string" || provided.trim() === "" || !isAbsolute(provided.trim())) {
      throw new CodebaseMapError("CODEBASE_ROOT_INVALID", "root must be an absolute directory path");
    }
    return canonicalRoot(provided);
  }
  const configured = env[CODEBASE_MAP_ENV_ROOT];
  if (configured === undefined || configured.trim() === "") {
    throw new CodebaseMapError("CODEBASE_ROOT_REQUIRED", "set root explicitly or configure BBDB_CODEBASE_ROOT; the server working directory is never assumed");
  }
  if (!isAbsolute(configured.trim())) {
    throw new CodebaseMapError("CODEBASE_ROOT_INVALID", "BBDB_CODEBASE_ROOT must be an absolute directory path");
  }
  return canonicalRoot(configured);
}
