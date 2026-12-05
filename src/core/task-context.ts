/** Versioned, explicit task checkpoints kept outside the primary memory database. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { canonicalJson, sha256Hex } from "./text.ts";

export const TASK_CONTEXT_FORMAT = "blackbird-task-context-v1";

/** Optional derived state produced by the bounded Context Compaction Engine. */
export interface TaskContextCompactionMetadata {
  format: "blackbirddb-context-compaction-v1";
  generation: number;
  parent_checkpoint_id: string | null;
  source_event_range: { start: number | null; end: number | null; watermark: number | null };
  compiler_version: string;
  budget_tier: "compact" | "standard" | "detailed" | "recovery";
  budget_bytes: number;
  dependency_fingerprint: string;
  validation_status: "VALID" | "UNVERIFIED";
  state_digest: string;
  current_phase: string | null;
  decisions: Array<{ text: string; status: "PROVEN" | "UNPROVEN" | "UNKNOWN"; provenance: string }>;
  pending_actions: string[];
  unresolved_errors: string[];
  references: Array<{ kind: string; id: string; status: string; provenance: string }>;
  omitted: string[];
}

export interface TaskContextInput {
  project: string;
  root: string;
  session_id: string;
  objective: string;
  acceptance_criteria: string[];
  constraints: string[];
  confirmed_facts: Array<{ text: string; sources: string[] }>;
  hypotheses: Array<{ text: string; status: "UNPROVEN" | "BLOCKED" }>;
  rejected_hypotheses: Array<{ text: string; reason: string; source: string }>;
  completed_actions: Array<{ text: string; source: string }>;
  checks: Array<{ command: string; result: string; status: "PROVEN" | "UNPROVEN" | "BLOCKED"; source: string }>;
  blockers: string[];
  next_action: string;
  changed_files: string[];
  branch?: string;
  /** Exact causal investigation restored with this task checkpoint. */
  investigation_id?: string;
  /** Bounded advisory procedural skill bindings restored with the checkpoint. */
  active_procedural_skills?: Array<{ skill_id: string; version: number }>;
  /** Derived, bounded compaction metadata. Original history remains authoritative. */
  compaction?: TaskContextCompactionMetadata;
}

export interface StoredTaskContext extends TaskContextInput {
  format: typeof TASK_CONTEXT_FORMAT;
  id: string;
  content_hash: string;
  saved_at: string;
  git_revision: string | null;
  changed_file_hashes: Record<string, string>;
  restored_from?: string;
}

export interface LoadedTaskContext {
  state: StoredTaskContext;
  freshness: "CURRENT" | "STALE" | "UNVERIFIED";
  stale_reasons: string[];
}

export interface TaskContextOptions {
  stateDir?: string;
  now?: Date;
  restoredFrom?: string;
}

function hashBytes(value: Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

function text(value: unknown, field: string, max = 3000): string {
  if (typeof value !== "string" || value.trim() === "" || Array.from(value).length > max) {
    throw new TypeError(`TASK_CONTEXT_INVALID:${field}`);
  }
  return value.trim();
}

function stringList(value: unknown, field: string, maxItems = 24): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new TypeError(`TASK_CONTEXT_INVALID:${field}`);
  return [...new Set(value.map((item, index) => text(item, `${field}[${index}]`)))];
}

function rows<T>(value: unknown, field: string, maxItems: number, parse: (item: unknown, index: number) => T): T[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new TypeError(`TASK_CONTEXT_INVALID:${field}`);
  return value.map(parse);
}

function compactionMetadata(value: unknown): TaskContextCompactionMetadata | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("TASK_CONTEXT_INVALID:compaction");
  const row = value as Record<string, unknown>;
  const format = row.format;
  if (format !== "blackbirddb-context-compaction-v1") throw new TypeError("TASK_CONTEXT_INVALID:compaction.format");
  const generation = row.generation;
  if (!Number.isSafeInteger(generation) || Number(generation) < 1) throw new TypeError("TASK_CONTEXT_INVALID:compaction.generation");
  const tier = row.budget_tier;
  if (tier !== "compact" && tier !== "standard" && tier !== "detailed" && tier !== "recovery") throw new TypeError("TASK_CONTEXT_INVALID:compaction.budget_tier");
  const budget = row.budget_bytes;
  if (!Number.isSafeInteger(budget) || Number(budget) < 1) throw new TypeError("TASK_CONTEXT_INVALID:compaction.budget_bytes");
  const textField = (name: string, max = 512): string => text(row[name], `compaction.${name}`, max);
  const nullableText = (name: string): string | null => row[name] === null ? null : textField(name, 512);
  const range = row.source_event_range;
  if (range === null || typeof range !== "object" || Array.isArray(range)) throw new TypeError("TASK_CONTEXT_INVALID:compaction.source_event_range");
  const source = range as Record<string, unknown>;
  const integerOrNull = (name: string): number | null => source[name] === null ? null : Number.isSafeInteger(source[name]) && Number(source[name]) >= 0 ? Number(source[name]) : (() => { throw new TypeError(`TASK_CONTEXT_INVALID:compaction.source_event_range.${name}`); })();
  const decisions = rows(row.decisions, "compaction.decisions", 24, (item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new TypeError(`TASK_CONTEXT_INVALID:compaction.decisions[${index}]`);
    const decision = item as Record<string, unknown>;
    const status = decision.status;
    if (status !== "PROVEN" && status !== "UNPROVEN" && status !== "UNKNOWN") throw new TypeError(`TASK_CONTEXT_INVALID:compaction.decisions[${index}].status`);
    return { text: text(decision.text, `compaction.decisions[${index}].text`), status, provenance: text(decision.provenance, `compaction.decisions[${index}].provenance`, 512) };
  });
  const references = rows(row.references, "compaction.references", 48, (item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new TypeError(`TASK_CONTEXT_INVALID:compaction.references[${index}]`);
    const ref = item as Record<string, unknown>;
    return { kind: text(ref.kind, `compaction.references[${index}].kind`, 80), id: text(ref.id, `compaction.references[${index}].id`, 256), status: text(ref.status, `compaction.references[${index}].status`, 80), provenance: text(ref.provenance, `compaction.references[${index}].provenance`, 512) };
  });
  return {
    format: "blackbirddb-context-compaction-v1", generation: Number(generation),
    parent_checkpoint_id: nullableText("parent_checkpoint_id"),
    source_event_range: { start: integerOrNull("start"), end: integerOrNull("end"), watermark: integerOrNull("watermark") },
    compiler_version: textField("compiler_version", 128), budget_tier: tier, budget_bytes: Number(budget),
    dependency_fingerprint: textField("dependency_fingerprint", 128), validation_status: row.validation_status === "VALID" ? "VALID" : row.validation_status === "UNVERIFIED" ? "UNVERIFIED" : (() => { throw new TypeError("TASK_CONTEXT_INVALID:compaction.validation_status"); })(),
    state_digest: textField("state_digest", 128), current_phase: row.current_phase === null ? null : textField("current_phase", 256),
    decisions, pending_actions: stringList(row.pending_actions, "compaction.pending_actions", 24), unresolved_errors: stringList(row.unresolved_errors, "compaction.unresolved_errors", 24), references,
    omitted: stringList(row.omitted, "compaction.omitted", 24),
  };
}

function normalizeRelativeFile(root: string, value: unknown): string {
  const source = text(value, "changed_files", 400);
  if (isAbsolute(source) || source.includes("\0")) throw new TypeError("TASK_CONTEXT_FILE_INVALID");
  const normalized = source.replace(/\\/g, "/");
  if (normalized.split("/").some((part) => part === ".." || part === "")) throw new TypeError("TASK_CONTEXT_FILE_INVALID");
  const absolute = resolve(root, normalized);
  const rel = relative(root, absolute);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new TypeError("TASK_CONTEXT_FILE_INVALID");
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new TypeError("TASK_CONTEXT_FILE_INVALID");
  const real = realpathSync.native(absolute);
  const realRel = relative(root, real);
  if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) throw new TypeError("TASK_CONTEXT_FILE_INVALID");
  return normalized;
}

export function currentGitRevision(root: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 700, windowsHide: true }).trim() || null;
  } catch { return null; }
}

function currentGitBranch(root: string): string | null {
  try {
    return execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 700, windowsHide: true }).trim() || null;
  } catch { return null; }
}

function canonicalRoot(root: string): string {
  const absolute = resolve(root);
  if (!existsSync(absolute) || !lstatSync(absolute).isDirectory()) throw new TypeError("TASK_CONTEXT_ROOT_INVALID");
  return realpathSync.native(absolute);
}

function defaultStateDir(env: Record<string, string | undefined> = process.env): string {
  return env.BBDB_TASK_CONTEXT_DIR?.trim()
    || join(env.LOCALAPPDATA ?? env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "blackbird-db-cluster", "task-context");
}

function key(value: string): string { return sha256Hex(value).slice(0, 32); }

function pathIsInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalProspectivePath(path: string): string {
  let ancestor = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(ancestor)) {
    const parent = resolve(ancestor, "..");
    if (parent === ancestor) throw new TypeError("TASK_CONTEXT_STORE_PATH_INVALID");
    suffix.unshift(ancestor.slice(parent.length + 1));
    ancestor = parent;
  }
  return resolve(realpathSync.native(ancestor), ...suffix);
}

function scopedDir(input: Pick<TaskContextInput, "project" | "root" | "session_id">, options: TaskContextOptions = {}): { dir: string; root: string } {
  const root = canonicalRoot(input.root);
  const dir = canonicalProspectivePath(options.stateDir ?? defaultStateDir());
  if (pathIsInside(root, dir)) {
    throw new TypeError("TASK_CONTEXT_STORE_INSIDE_PROJECT");
  }
  const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
  return { dir: join(dir, key(input.project), key(rootKey), key(input.session_id)), root };
}

function validateInput(input: TaskContextInput): TaskContextInput {
  const project = text(input.project, "project", 200);
  const root = canonicalRoot(text(input.root, "root", 1000));
  const session_id = text(input.session_id, "session_id", 200);
  const acceptance_criteria = stringList(input.acceptance_criteria, "acceptance_criteria");
  const constraints = stringList(input.constraints, "constraints");
  const confirmed_facts = rows(input.confirmed_facts, "confirmed_facts", 32, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:confirmed_facts[${i}]`);
    const value = row as Record<string, unknown>;
    const sources = stringList(value.sources, `confirmed_facts[${i}].sources`, 12);
    if (sources.length === 0) throw new TypeError(`TASK_CONTEXT_INVALID:confirmed_facts[${i}].sources`);
    return { text: text(value.text, `confirmed_facts[${i}].text`), sources };
  });
  const hypotheses = rows(input.hypotheses, "hypotheses", 32, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:hypotheses[${i}]`);
    const value = row as Record<string, unknown>;
    const status = value.status;
    if (status !== "UNPROVEN" && status !== "BLOCKED") throw new TypeError(`TASK_CONTEXT_INVALID:hypotheses[${i}].status`);
    return { text: text(value.text, `hypotheses[${i}].text`), status };
  });
  const rejected_hypotheses = rows(input.rejected_hypotheses, "rejected_hypotheses", 32, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:rejected_hypotheses[${i}]`);
    const value = row as Record<string, unknown>;
    return { text: text(value.text, `rejected_hypotheses[${i}].text`), reason: text(value.reason, `rejected_hypotheses[${i}].reason`), source: text(value.source, `rejected_hypotheses[${i}].source`, 500) };
  });
  const completed_actions = rows(input.completed_actions, "completed_actions", 48, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:completed_actions[${i}]`);
    const value = row as Record<string, unknown>;
    return { text: text(value.text, `completed_actions[${i}].text`), source: text(value.source, `completed_actions[${i}].source`, 500) };
  });
  const checks = rows(input.checks, "checks", 32, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:checks[${i}]`);
    const value = row as Record<string, unknown>;
    const status = value.status;
    if (status !== "PROVEN" && status !== "UNPROVEN" && status !== "BLOCKED") throw new TypeError(`TASK_CONTEXT_INVALID:checks[${i}].status`);
    return { command: text(value.command, `checks[${i}].command`, 500), result: text(value.result, `checks[${i}].result`), status, source: text(value.source, `checks[${i}].source`, 500) };
  });
  const changed_files = [...new Set(input.changed_files.map((file) => normalizeRelativeFile(root, file)))].sort();
  const branch = input.branch === undefined ? undefined : text(input.branch, "branch", 200);
  const investigation_id = input.investigation_id === undefined ? undefined : text(input.investigation_id, "investigation_id", 160);
  const active_procedural_skills = input.active_procedural_skills === undefined ? undefined : rows(input.active_procedural_skills, "active_procedural_skills", 8, (row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TypeError(`TASK_CONTEXT_INVALID:active_procedural_skills[${i}]`);
    const value = row as Record<string, unknown>;
    const skill_id = text(value.skill_id, `active_procedural_skills[${i}].skill_id`, 100);
    const version = value.version;
    if (!Number.isInteger(version) || Number(version) < 1 || Number(version) > 1_000_000) throw new TypeError(`TASK_CONTEXT_INVALID:active_procedural_skills[${i}].version`);
    return { skill_id, version: Number(version) };
  });
  const compaction = compactionMetadata(input.compaction);
  return {
    project, root, session_id,
    objective: text(input.objective, "objective"),
    acceptance_criteria, constraints, confirmed_facts, hypotheses, rejected_hypotheses,
    completed_actions, checks, blockers: stringList(input.blockers, "blockers"),
    next_action: text(input.next_action, "next_action"), changed_files,
    ...(branch === undefined ? {} : { branch }),
    ...(investigation_id === undefined ? {} : { investigation_id }),
    ...(active_procedural_skills === undefined ? {} : { active_procedural_skills }),
    ...(compaction === undefined ? {} : { compaction }),
  };
}

function checkpointPath(input: Pick<TaskContextInput, "project" | "root" | "session_id">, options: TaskContextOptions = {}): string {
  return scopedDir(input, options).dir;
}

function readCheckpoint(path: string): StoredTaskContext | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredTaskContext;
    if (parsed.format !== TASK_CONTEXT_FORMAT || !/^taskctx_[a-f0-9]{24}$/u.test(parsed.id) || !/^[a-f0-9]{64}$/u.test(parsed.content_hash)) return null;
    if (typeof parsed.project !== "string" || typeof parsed.root !== "string" || typeof parsed.session_id !== "string") return null;
    if (typeof parsed.saved_at !== "string" || !Number.isFinite(Date.parse(parsed.saved_at))) return null;
    const { id, content_hash, saved_at, ...content } = parsed;
    const expectedHash = sha256Hex(canonicalJson(content));
    if (content_hash !== expectedHash || id !== `taskctx_${expectedHash.slice(0, 24)}`) return null;
    return parsed;
  } catch { return null; }
}

export function saveTaskContext(input: TaskContextInput, options: TaskContextOptions = {}): StoredTaskContext {
  const normalized = validateInput(input);
  const { dir, root } = scopedDir(normalized, options);
  const changed_file_hashes = Object.fromEntries(normalized.changed_files.map((file) => [file, hashBytes(readFileSync(resolve(root, file)))]));
  const revision = currentGitRevision(root);
  const branch = normalized.branch ?? currentGitBranch(root);
  const payload = {
    ...normalized,
    ...(branch === null ? {} : { branch }),
    format: TASK_CONTEXT_FORMAT,
    git_revision: revision,
    changed_file_hashes,
    ...(options.restoredFrom === undefined ? {} : { restored_from: options.restoredFrom }),
  };
  const content_hash = sha256Hex(canonicalJson(payload));
  const id = `taskctx_${content_hash.slice(0, 24)}`;
  const state = { ...payload, id, content_hash, saved_at: (options.now ?? new Date()).toISOString() } as StoredTaskContext;
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${id}.json`);
  if (!existsSync(target)) {
    try { writeFileSync(target, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" }); }
    catch (error) { if (!existsSync(target)) throw error; }
  }
  const existing = readCheckpoint(target);
  if (existing === null || existing.content_hash !== content_hash) throw new Error("TASK_CONTEXT_CHECKPOINT_CONFLICT");
  return existing;
}

export function loadTaskContext(input: Pick<TaskContextInput, "project" | "root" | "session_id">, options: TaskContextOptions = {}): LoadedTaskContext | null {
  const root = canonicalRoot(input.root);
  const dir = checkpointPath({ ...input, root }, options);
  if (!existsSync(dir)) return null;
  const states = readdirSync(dir).filter((name) => /^taskctx_[a-f0-9]{24}\.json$/u.test(name))
    .map((name) => readCheckpoint(join(dir, name))).filter((state): state is StoredTaskContext => state !== null)
    .filter((state) => state.project === input.project && state.root === root && state.session_id === input.session_id);
  states.sort((a, b) => a.saved_at.localeCompare(b.saved_at) || a.id.localeCompare(b.id));
  const state = states.at(-1);
  if (state === undefined) return null;
  const reasons: string[] = [];
  const currentRevision = currentGitRevision(root);
  if (state.git_revision === null || currentRevision === null) reasons.push("git_revision_unavailable");
  else if (state.git_revision !== currentRevision) reasons.push("git_revision_changed");
  for (const [file, expected] of Object.entries(state.changed_file_hashes)) {
    try {
      const normalized = normalizeRelativeFile(root, file);
      if (hashBytes(readFileSync(resolve(root, normalized))) !== expected) reasons.push(`changed_file_modified:${file}`);
    } catch { reasons.push(`changed_file_unavailable:${file}`); }
  }
  return { state, freshness: reasons.some((item) => item === "git_revision_changed" || item.startsWith("changed_file_")) ? "STALE" : reasons.length > 0 ? "UNVERIFIED" : "CURRENT", stale_reasons: reasons };
}

export function restoreTaskContext(id: string, input: Pick<TaskContextInput, "project" | "root" | "session_id">, options: TaskContextOptions = {}): StoredTaskContext {
  if (!/^taskctx_[a-f0-9]{24}$/u.test(id)) throw new TypeError("TASK_CONTEXT_ID_INVALID");
  const { dir, root } = scopedDir(input, options);
  const source = readCheckpoint(join(dir, `${id}.json`));
  if (source === null || source.project !== input.project || source.root !== root || source.session_id !== input.session_id) throw new Error("TASK_CONTEXT_NOT_FOUND");
  const { id: _id, content_hash: _hash, saved_at: _savedAt, restored_from: _restored, ...content } = source;
  const payload = { ...content, restored_from: source.id };
  const content_hash = sha256Hex(canonicalJson(payload));
  const restored: StoredTaskContext = {
    ...payload,
    id: `taskctx_${content_hash.slice(0, 24)}`,
    content_hash,
    // A caller may inject a deterministic clock earlier than the source
    // checkpoint (as the test and maintenance tools do).  A restored
    // checkpoint is still the newest operation, so keep it after its source
    // in the sidecar ordering without changing the content hash.
    saved_at: new Date(Math.max(options.now?.getTime() ?? Date.now(), Date.parse(source.saved_at) + 1)).toISOString(),
  };
  const target = join(dir, `${restored.id}.json`);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(target)) {
    try { writeFileSync(target, `${JSON.stringify(restored, null, 2)}\n`, { flag: "wx" }); }
    catch (error) { if (!existsSync(target)) throw error; }
  }
  const existing = readCheckpoint(target);
  if (existing === null || existing.content_hash !== restored.content_hash) throw new Error("TASK_CONTEXT_CHECKPOINT_CONFLICT");
  return existing;
}

export function taskContextStorePath(input: Pick<TaskContextInput, "project" | "root" | "session_id">, options: TaskContextOptions = {}): string {
  return checkpointPath(input, options);
}
