/**
 * Plugin configuration: what the auto-snapshot plugin watches, how often it
 * writes, and the hard limits that keep a snapshot small (SPEC.md §8).
 *
 * Two rules here are load-bearing and come from the storage core, not from
 * taste:
 *
 *  1. `project` is REQUIRED and has NO default. `createSnapshot` rejects a
 *     document without it, and inventing one ("unknown", the folder name, a
 *     constant) would silently split or merge projects. When no project can be
 *     resolved the plugin refuses to snapshot and says so, instead of guessing.
 *
 *  2. `evidence[].at` is PART OF THE CONTENT HASH (core `text.ts omitKeys` is a
 *     shallow removal of top-level keys only, and `snapshotContentHash` ignores
 *     just `["timestamp", "session_id"]`). Re-stamping `at` on every tick would
 *     change the hash on every tick and produce one snapshot per tick - exactly
 *     the failure the dedup rule exists to prevent. `evidenceAtStrategy` is
 *     therefore fixed to "reuse", and `evidenceTtlMs` only decides when an
 *     observation is dropped from the ledger, never when it is re-stamped.
 */

import { DB_ENV_VAR, DEFAULT_DB_PATH } from "../core/store.ts";

/** Env var carrying the project name when the config file does not. */
export const PROJECT_ENV_VAR = "BLACKBIRD_PROJECT";

/** Env var carrying the snapshot cadence, for hosts without plugin options. */
export const TRIGGER_ENV_VAR = "BLACKBIRD_SNAPSHOT_EVERY_N";

/** Env var carrying the TASK 22 compaction opt-in. OFF unless explicitly on. */
export const COMPACTION_ENV_VAR = "BLACKBIRD_COMPACTION";

/** Env var carrying the compaction record cap. Clamped into the TASK 22 band. */
export const COMPACTION_RECORDS_ENV_VAR = "BLACKBIRD_COMPACTION_RECORDS";
export const CONTEXT_BRIDGE_ENV_VAR = "BLACKBIRD_CONTEXT_BRIDGE";
export const CONTEXT_MAX_RECORDS_ENV_VAR = "BLACKBIRD_CONTEXT_MAX_RECORDS";
export const CONTEXT_MAX_TOKENS_ENV_VAR = "BLACKBIRD_CONTEXT_MAX_TOKENS";
export const CONTEXT_TIMEOUT_ENV_VAR = "BLACKBIRD_CONTEXT_TIMEOUT_MS";
export const MEMORY_RUNTIME_ENV_VAR = "BBDB_MEMORY_RUNTIME";
export const MEMORY_RUNTIME_CODEX_ENV_VAR = "BBDB_MEMORY_RUNTIME_CODEX";
export const MEMORY_RUNTIME_OPENCODE_ENV_VAR = "BBDB_MEMORY_RUNTIME_OPENCODE";

/** TASK 22: the "3-5 most valuable records". 3 by default, 5 hard-capped. */
export const DEFAULT_COMPACTION_MAX_RECORDS = 3;
export const COMPACTION_MAX_RECORDS = 5;

/**
 * The injected block is measured in characters and bounded on both sides: TASK 38
 * criterion 16 forbids injecting all memory, so no option may make the block
 * unbounded, and a bad value may not shrink it to a single truncated word and
 * still report success.
 */
export const DEFAULT_COMPACTION_MAX_CHARS = 800;
export const MIN_COMPACTION_MAX_CHARS = 200;
export const MAX_COMPACTION_MAX_CHARS = 4000;

export const DEFAULT_CONTEXT_MAX_RECORDS = 6;
export const MAX_CONTEXT_MAX_RECORDS = 6;
export const DEFAULT_CONTEXT_MAX_TOKENS = 800;
export const MAX_CONTEXT_MAX_TOKENS = 1200;
export const DEFAULT_CONTEXT_TIMEOUT_MS = 150;
export const MIN_CONTEXT_TIMEOUT_MS = 25;
export const MAX_CONTEXT_TIMEOUT_MS = 1000;

/**
 * SPEC.md §8: "Significant excludes read-only tools (read, grep, glob, list,
 * search)". Used verbatim; anything not in this set counts as significant,
 * which is the safe direction (over-counting costs one extra dedup check,
 * under-counting loses snapshots).
 */
export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "glob", "list", "search"];

/**
 * SPEC.md §8 names `session.idle` and `session.compacted`. The probe on
 * OpenCode v2.0.22 did NOT deliver either: `session.idle` never arrived, not
 * even after 10s of inactivity against a long-lived server, while
 * `session.execution.succeeded` arrived at exactly that moment.
 *
 * So the defaults are the MEASURED names first, with the SPEC names kept as
 * tolerated extras. An unverified name that never fires costs cadence and
 * nothing else: every name is looked up in a Set, so an unknown name is simply
 * never matched.
 */
export const DEFAULT_IDLE_EVENTS: readonly string[] = ["session.execution.succeeded", "session.idle"];

/** Never observed delivered; tolerated so a future/older server that does emit
 *  them gets the snapshot instead of silently losing the highest-value moment. */
export const DEFAULT_COMPACTED_EVENTS: readonly string[] = [
  "session.compacted",
  "session.compaction.ended",
];

/**
 * Delivered by the probe; but it fired once per ASSISTANT STEP (5 times for a
 * 4-tool-call turn), not once per subtask. SPEC.md §8 assumes "snapshot on
 * subtask completion", so wiring it as a default trigger would mint a snapshot
 * every few seconds. It is wired and OFF by default; `onStep` turns it on.
 */
export const DEFAULT_STEP_EVENTS: readonly string[] = ["session.step.ended"];

/** Delivered by the probe; the pair that brackets a completed tool operation. */
export const DEFAULT_TOOL_EVENTS: readonly string[] = ["session.tool.success", "session.tool.failed"];

/** SPEC.md §8 defaults. */
export const DEFAULT_SIGNIFICANT_OPS_TRIGGER = 25;
export const DEFAULT_LARGE_EDIT_LINES = 400;
export const DEFAULT_DEBOUNCE_MS = 5_000;

export interface PluginLimits {
  /** Hard cap on `evidence` entries in one snapshot. */
  maxEvidenceItems: number;
  /** Hard cap on `important_files`. */
  maxImportantFiles: number;
  /** Hard cap on each of completed/in_progress/blocked/decisions. */
  maxListItems: number;
  /** Hard cap on any single string the plugin composes. */
  maxStringChars: number;
}

export const DEFAULT_LIMITS: PluginLimits = {
  maxEvidenceItems: 12,
  maxImportantFiles: 20,
  maxListItems: 20,
  maxStringChars: 400,
};

export interface PluginConfig {
  /**
   * REQUIRED, no default. Resolved from, in order: explicit option, the
   * `BLACKBIRD_PROJECT` env var, the OpenCode project id observed on ctx.
   * If none of the three yields a value, `project` is null and the plugin
   * refuses to write.
   */
  project: string | null;
  /** Where the SQLite file lives. Null means "resolve via core dbPathFromEnv". */
  dbPath: string | null;
  /** Master switch. When false the plugin loads and does nothing. */
  enabled: boolean;
  /** Snapshot when an execution/idle event arrives. */
  onIdle: boolean;
  /** Snapshot when a compaction event arrives. */
  onCompacted: boolean;
  /**
   * Snapshot on `session.step.ended`. OFF by default: the event was measured
   * firing once per assistant step, not per subtask.
   */
  onStep: boolean;
  /**
   * TASK 22, OPTIONAL and OFF by default. When true the plugin registers the
   * MEASURED v2 `ctx.session.hook("compaction", ...)` and appends a bounded
   * memory block to the compaction prompt. Nothing else in this plugin depends on
   * it, so a host without the surface loses only this hint.
   */
  compactionContext: boolean;
  /** How many records the compaction block may carry. TASK 22 band: 1..5. */
  compactionMaxRecords: number;
  /** Hard character budget for the compaction block. */
  compactionMaxChars: number;
  /**
   * The retrieval query. Null means "derive it from the compaction payload",
   * which is the only source that knows what the session is about. A caller that
   * wants a fixed query names it here.
   */
  compactionQuery: string | null;
  /** Request-scoped automatic memory retrieval; OFF unless explicitly enabled. */
  contextBridge: boolean;
  /** Hard cap is six records regardless of the configured value. */
  contextMaxRecords: number;
  /** Estimated token budget, hard-capped at 1200. */
  contextMaxTokens: number;
  /** Bounded retrieval and SQLite busy-wait budget. */
  contextTimeoutMs: number;
  /** Experimental host-controlled retrieval master switch; OFF by default. */
  memoryRuntime: boolean;
  /** Codex App Server adapter opt-in; OFF by default. */
  memoryRuntimeCodex: boolean;
  /** OpenCode native context adapter opt-in; OFF by default. */
  memoryRuntimeOpenCode: boolean;
  /** Snapshot after this many significant tool operations. 0 disables. */
  significantOps: number;
  /** Snapshot when one edit touches at least this many changed lines. 0 disables. */
  largeEditLines: number;
  /** Minimum wall-clock gap between two snapshot attempts, per plugin instance. */
  debounceMs: number;
  idleEvents: readonly string[];
  compactedEvents: readonly string[];
  stepEvents: readonly string[];
  toolEvents: readonly string[];
  readOnlyTools: readonly string[];
  limits: PluginLimits;
}

export interface PluginConfigOverrides {
  project?: string | undefined;
  dbPath?: string | undefined;
  enabled?: boolean | undefined;
  onIdle?: boolean | undefined;
  onCompacted?: boolean | undefined;
  onStep?: boolean | undefined;
  compactionContext?: boolean | undefined;
  compactionMaxRecords?: number | undefined;
  compactionMaxChars?: number | undefined;
  compactionQuery?: string | undefined;
  contextBridge?: boolean | undefined;
  contextMaxRecords?: number | undefined;
  contextMaxTokens?: number | undefined;
  contextTimeoutMs?: number | undefined;
  memoryRuntime?: boolean | undefined;
  memoryRuntimeCodex?: boolean | undefined;
  memoryRuntimeOpenCode?: boolean | undefined;
  significantOps?: number | undefined;
  largeEditLines?: number | undefined;
  debounceMs?: number | undefined;
  idleEvents?: readonly string[] | undefined;
  compactedEvents?: readonly string[] | undefined;
  stepEvents?: readonly string[] | undefined;
  toolEvents?: readonly string[] | undefined;
  readOnlyTools?: readonly string[] | undefined;
  limits?: Partial<PluginLimits> | undefined;
}

/** What the host may hand us. Both bags are optional and never trusted. */
export interface PluginConfigSources {
  options?: unknown;
  env?: Record<string, string | undefined>;
  /** `ctx.location.project.id` / `.directory`, measured on OpenCode v2.0.22. */
  projectId?: string | null | undefined;
  projectDirectory?: string | null | undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function readStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  return items.length === value.length ? items : undefined;
}

function readBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * An env var has to be spelled, not merely present: `BLACKBIRD_COMPACTION=`
 * must not enable anything, and `BLACKBIRD_COMPACTION=maybe` must not either.
 * The true-spellings are the HOST's own set, read out of the shipped OpenCode
 * v2.0.22 bundle (`["true","1","on","yes"]`, case-insensitive), so this cannot
 * disagree with the surface it is gating. Anything else is `undefined`, and an
 * undefined env value falls back to the default exactly as `readNumber` does for
 * BLACKBIRD_SNAPSHOT_EVERY_N - one bad value never becomes a decision.
 */
function readEnvBool(value: string | undefined): boolean | undefined {
  const text = readString(value);
  if (text === undefined) return undefined;
  const token = text.toLowerCase();
  if (["true", "1", "on", "yes"].includes(token)) return true;
  if (["false", "0", "off", "no"].includes(token)) return false;
  return undefined;
}

/**
 * A numeric env var for a knob that must never be decided by a typo.
 *
 * `readNumber(Number(env[X]))` - the BLACKBIRD_SNAPSHOT_EVERY_N convention -
 * resolves an EMPTY value to 0, because `Number("")` is 0. That is harmless for
 * an "N operations" counter, where 0 legitimately means "disabled", but it is
 * wrong for a cap with a legal range: `BLACKBIRD_COMPACTION_RECORDS=` would
 * become 1 rather than "unset". So blank means unset here, and only here.
 */
function readEnvNumberStrict(value: string | undefined): number | undefined {
  const text = readString(value);
  if (text === undefined) return undefined;
  return readNumber(Number(text));
}

function clampContextInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Merge the host's plugin options, the environment and the observed ctx into
 * one config. Every field is resolved from a fact; nothing here invents a
 * project, and every numeric knob is clamped so a bad option cannot produce a
 * snapshot on every single tool call.
 */
/**
 * The LAST path segment, tolerating either separator and a trailing one.
 * Written out rather than imported so this module keeps zero imports.
 */
function baseName(absolute: string): string {
  const trimmed = absolute.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  const base = cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
  return base === "" ? trimmed : base;
}

export function resolveConfig(sources: PluginConfigSources = {}): PluginConfig {
  const options = asRecord(sources.options);
  const env = sources.env ?? {};

  const envProject = readString(env[PROJECT_ENV_VAR]);
  const ctxProject = readString(sources.projectId) ?? null;
  // MEASURED DEFECT, fixed here. The MCP layer derives the project as the LAST
  // PATH SEGMENT of its working directory (`deriveProject` in src/mcp/tools.ts);
  // this layer used `ctx.location.project.id`, which OpenCode v2.0.22 reports as
  // an OPAQUE HASH. The two writers therefore filed the same project's memory
  // under two different keys -- measured live: the agent's own snapshot carried
  // project "BlackBirdDB" while the plugin's carried
  // "1f858a9214d09648b8b97d0c9fab1b01a2875a3b". A project-scoped search could
  // never reach the plugin's snapshots. The directory basename is tried BEFORE
  // the opaque id, and only if the host gives no directory at all does the hash
  // remain as a last resort, which is strictly better than a split namespace.
  const ctxDirectory = readString(sources.projectDirectory);
  const dirProject = ctxDirectory === undefined ? null : baseName(ctxDirectory);
  const project =
    readString(options["project"]) ?? envProject ?? dirProject ?? ctxProject;

  const envTrigger = readNumber(Number(env[TRIGGER_ENV_VAR]));
  const limitsOptions = asRecord(options["limits"]);

  const envCompactionRecords = readEnvNumberStrict(env[COMPACTION_RECORDS_ENV_VAR]);
  const envContextMaxRecords = readEnvNumberStrict(env[CONTEXT_MAX_RECORDS_ENV_VAR]);
  const envContextMaxTokens = readEnvNumberStrict(env[CONTEXT_MAX_TOKENS_ENV_VAR]);
  const envContextTimeout = readEnvNumberStrict(env[CONTEXT_TIMEOUT_ENV_VAR]);

  const significantOpsRaw =
    readNumber(options["significantOps"]) ?? envTrigger ?? DEFAULT_SIGNIFICANT_OPS_TRIGGER;
  const largeEditRaw = readNumber(options["largeEditLines"]) ?? DEFAULT_LARGE_EDIT_LINES;
  const debounceRaw = readNumber(options["debounceMs"]) ?? DEFAULT_DEBOUNCE_MS;

  return {
    project: project ?? null,
    dbPath: readString(options["dbPath"]) ?? readString(env[DB_ENV_VAR]) ?? null,
    enabled: readBool(options["enabled"]) ?? true,
    onIdle: readBool(options["onIdle"]) ?? true,
    onCompacted: readBool(options["onCompacted"]) ?? true,
    onStep: readBool(options["onStep"]) ?? false,
    // OFF unless explicitly opted in, so v1 behaviour is byte-identical for
    // anyone who has not asked for the compaction hook.
    compactionContext: readBool(options["compactionContext"]) ?? readEnvBool(env[COMPACTION_ENV_VAR]) ?? false,
    compactionMaxRecords: clampCompactionRecords(
      readNumber(options["compactionMaxRecords"]) ?? envCompactionRecords,
    ),
    compactionMaxChars: clampCompactionChars(readNumber(options["compactionMaxChars"])),
    compactionQuery: readString(options["compactionQuery"]) ?? null,
    contextBridge: readBool(options["contextBridge"]) ?? readEnvBool(env[CONTEXT_BRIDGE_ENV_VAR]) ?? false,
    contextMaxRecords: clampContextInteger(
      readNumber(options["contextMaxRecords"]) ?? envContextMaxRecords,
      DEFAULT_CONTEXT_MAX_RECORDS,
      1,
      MAX_CONTEXT_MAX_RECORDS,
    ),
    contextMaxTokens: clampContextInteger(
      readNumber(options["contextMaxTokens"]) ?? envContextMaxTokens,
      DEFAULT_CONTEXT_MAX_TOKENS,
      1,
      MAX_CONTEXT_MAX_TOKENS,
    ),
    contextTimeoutMs: clampContextInteger(
      readNumber(options["contextTimeoutMs"]) ?? envContextTimeout,
      DEFAULT_CONTEXT_TIMEOUT_MS,
      MIN_CONTEXT_TIMEOUT_MS,
      MAX_CONTEXT_TIMEOUT_MS,
    ),
    memoryRuntime: readBool(options["memoryRuntime"]) ?? readEnvBool(env[MEMORY_RUNTIME_ENV_VAR]) ?? false,
    memoryRuntimeCodex: readBool(options["memoryRuntimeCodex"]) ?? readEnvBool(env[MEMORY_RUNTIME_CODEX_ENV_VAR]) ?? false,
    memoryRuntimeOpenCode: readBool(options["memoryRuntimeOpenCode"]) ?? readEnvBool(env[MEMORY_RUNTIME_OPENCODE_ENV_VAR]) ?? false,
    significantOps: clampSignificantOps(significantOpsRaw),
    largeEditLines: clampNonNegative(largeEditRaw, DEFAULT_LARGE_EDIT_LINES),
    debounceMs: clampNonNegative(debounceRaw, DEFAULT_DEBOUNCE_MS),
    idleEvents: readStringList(options["idleEvents"]) ?? DEFAULT_IDLE_EVENTS,
    compactedEvents: readStringList(options["compactedEvents"]) ?? DEFAULT_COMPACTED_EVENTS,
    stepEvents: readStringList(options["stepEvents"]) ?? DEFAULT_STEP_EVENTS,
    toolEvents: readStringList(options["toolEvents"]) ?? DEFAULT_TOOL_EVENTS,
    readOnlyTools: (readStringList(options["readOnlyTools"]) ?? DEFAULT_READ_ONLY_TOOLS).map((tool) =>
      tool.toLowerCase(),
    ),
    limits: {
      maxEvidenceItems: clampPositive(
        readNumber(limitsOptions["maxEvidenceItems"]) ?? readNumber(options["maxEvidenceItems"]),
        DEFAULT_LIMITS.maxEvidenceItems,
      ),
      maxImportantFiles: clampPositive(
        readNumber(limitsOptions["maxImportantFiles"]) ?? readNumber(options["maxImportantFiles"]),
        DEFAULT_LIMITS.maxImportantFiles,
      ),
      maxListItems: clampPositive(
        readNumber(limitsOptions["maxListItems"]) ?? readNumber(options["maxListItems"]),
        DEFAULT_LIMITS.maxListItems,
      ),
      maxStringChars: clampPositive(
        readNumber(limitsOptions["maxStringChars"]) ?? readNumber(options["maxStringChars"]),
        DEFAULT_LIMITS.maxStringChars,
      ),
    },
  };
}

/** 0 disables the trigger; anything below 1 would snapshot on every operation. */
function clampSignificantOps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function clampNonNegative(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function clampPositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

/**
 * TASK 22's band is 3-5, and BOTH ends are enforced here rather than only the
 * ceiling: a cap of 0 would inject nothing while the feature still reported
 * itself as working, which is the silent-no-op failure this project keeps paying
 * for. Below the floor is therefore raised to 1, above the ceiling lowered to 5.
 */
function clampCompactionRecords(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_COMPACTION_MAX_RECORDS;
  return Math.min(COMPACTION_MAX_RECORDS, Math.max(1, Math.floor(value)));
}

function clampCompactionChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_COMPACTION_MAX_CHARS;
  return Math.min(MAX_COMPACTION_MAX_CHARS, Math.max(MIN_COMPACTION_MAX_CHARS, Math.floor(value)));
}

/** The core's own default, re-exported so tests can assert the plugin agrees. */
export const CONFIG_DEFAULT_DB_PATH = DEFAULT_DB_PATH;
