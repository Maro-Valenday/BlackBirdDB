/**
 * §12 TOOL SEARCH / DEFERRED TOOLS (TASK.md §12; SPEC-3.0-CLUSTER.md §4 row 9).
 *
 * WHAT §12 ASKS FOR, IN ITS OWN THREE SENTENCES
 * ---------------------------------------------
 *   1. "Создать capability layer для tools."                 -> a layer, not tools
 *   2. "Все инструменты не должны автоматически попадать в prompt."
 *   3. task -> identify required capabilities -> expose only relevant tools
 *
 * …then three classes to support (always available / deferred / searchable), the
 * base examples `filesystem, grep, bash, memory search`, the on-demand examples
 * `GitHub, deployment, Discord, database-specialised tools`, and "use the existing
 * OpenCode context/tool hooks if they are available".
 *
 * §12's HARD CONSTRAINT AND HOW IT IS HONOURED MECHANICALLY
 * ----------------------------------------------------------
 * §12's requirement is that not all tools enter the prompt automatically. The
 * tempting implementation is to add MCP tools and let the registry decide. THIS
 * MODULE DOES NOT, AND THE REASON IS STRUCTURAL RATHER THAN A PROMISE:
 *
 *   - It imports NOTHING from `src/mcp/**`. Not `MCP_TOOLS`, not `TOOL_NAMES`, not
 *     even the module. Its only imports are `../core/text.ts` (the tokenizer
 *     retrieval already uses) and `../plugin/config.ts` (see the §12 hooks section
 *     below). So it is not capable of registering a tool, and "runs with zero new
 *     MCP tools registered" is a property of the import graph rather than a promise
 *     about it.
 *   - It is a CAPABILITY LAYER over tool METADATA. A tool here is a
 *     `ToolMetadata` record: a name, a capability, a class, and a keyword list. No
 *     handler, no JSON Schema, no JSON-RPC anything. Metadata is enough to decide
 *     what goes in a prompt, and a prompt is all §12 is about.
 *   - THE WHOLE THING IS ONE PURE FUNCTION. `exposeTools(task)` is
 *     `(string, options) -> ToolExposure` with no clock, no filesystem, no network,
 *     no globals. §23 therefore cannot make this a single point of failure by
 *     construction, and the degradation tests exercise the injection paths anyway.
 *
 * THE THREE CLASSES, AND HOW THEY MAP ONTO TWO EXPORT NAMES
 * ---------------------------------------------------------
 * §12 names three classes and this section's export list names two tables. The
 * mapping, stated so it cannot be misread:
 *
 *   BASE_TOOLS        class "always"     — the four §12 names. Always in the prompt.
 *   DEFERRED_TOOLS    class "deferred"   — §12's on-demand examples (github,
 *                                          deployment, discord). Exposed only when
 *                                          the task calls the capability.
 *   SEARCHABLE_TOOLS  class "searchable" — §12's "database-specialised tools".
 *                                          ALSO deferred, and additionally
 *                                          discoverable by a query->tool step.
 *
 * `DEFERRED_TOOLS` is the whole on-demand catalogue and each entry self-describes
 * with its class; `SEARCHABLE_TOOLS` is exported as the filtered subset. Two tables
 * plus a derived view keeps §12's example lists readable while still making
 * "searchable" a real, non-empty class — and it must be non-empty, because a
 * searchable class with no members would make the query->tool resolution step
 * vacuous and its empty-result case untestable.
 *
 * DETERMINISM, IN EVERY STEP (the brief asked for it explicitly)
 * -------------------------------------------------------------
 *   - `requiredCapabilities` returns capabilities in `CAPABILITIES` declaration
 *     order, never in match order. Two tasks matching the same capabilities in a
 *     different textual order produce the identical array.
 *   - `searchTools` ranks by (score DESC, name ASC) and `name` is unique, so the
 *     order is total. There is no tie a caller has to break.
 *   - `exposeTools` walks the effective catalogue in order throughout, so every
 *     array it returns is a projection of one frozen list.
 *   - No clock, no `Math.random`, no `Set` iteration order leaking into output. A
 *     test calls `exposeTools` twice on the same input and compares the JSON of
 *     both results.
 *
 * THE EMPTY RESULT IS EXPLICIT, NOT AN EMPTY ARRAY
 * -----------------------------------------------
 * `searchTools` returns a `ToolSearchResult` carrying `hits` AND a `reason` from a
 * closed set (`ALL_TERMS_EMPTY`, `NO_SEARCHABLE_CAPABILITY`, `NO_TERM_MATCH`,
 * `MATCHED`). An empty array with no reason is indistinguishable from a search
 * that was never run, which is exactly the kind of silence this project keeps
 * paying for. `ToolExposure.searched` carries the same report, so a reader can see
 * WHY a searchable tool was withheld rather than inferring it.
 *
 * §12's LAST LINE, ANSWERED WITH A CITATION AND A MEASUREMENT
 * ---------------------------------------------------------
 * "Использовать существующие OpenCode context/tool hooks, если они доступны."
 *
 * Investigated, and the answer differs per surface, so here is both halves rather
 * than a vague "used where possible":
 *
 *   USED — `src/plugin/config.ts`. `resolveConfig(sources)` is pure (its env and
 *   options bags are injected; it reads no `process.env` when given `env: {}`) and
 *   already resolves `readOnlyTools` from `DEFAULT_READ_ONLY_TOOLS`. That list is
 *   the host's own statement about which tools are cheap and non-mutating, so this
 *   module reads it instead of declaring a second one: `ToolExposure` reports
 *   `read_only` per exposed tool, and a test asserts the set it reports equals the
 *   set `resolveConfig` returns, so the two surfaces cannot drift the way a
 *   duplicated constant would.
 *
 *   NOT USED — `src/plugin/index.ts`'s returned hooks object. That file's own header
 *   records that returning a hooks object from `setup` (`event`,
 *   `tool.execute.after`, `chat.message`) was "measured as NEVER INVOKED across
 *   three live runs" on OpenCode v2.0.22, and that only `ctx.event.subscribe`
 *   delivers. I did NOT re-measure that here and am not claiming to — it is the
 *   repository's own record, cited as such. Depending on a hook the host has
 *   already been observed not to call would make this module a non-functional
 *   single point of failure, the outcome §23 forbids. So the layer is a plain
 *   function a host can call from wherever it does have a place to call it,
 *   including the `ctx.session.hook("compaction", …)` the plugin DOES register.
 *
 * NO CLOCK, NO GLOBALS, NO HANDLE (SPEC §5 rules 3 and 4)
 * -------------------------------------------------------
 * Every table is frozen. Every function is pure over its arguments. The one piece of
 * host state in this file (`resolveConfig`) is called with an explicit env bag,
 * never `process.env`.
 */

import { tokenizeQuery } from "../core/text.ts";
import { resolveConfig, type PluginConfig } from "../plugin/config.ts";

/** Bumped when the catalogue, the capability table or the ranking changes. */
export const TOOLS_VERSION = 1;

/* ========================================================================== */
/* §12 the capability vocabulary                                              */
/* ========================================================================== */

/**
 * The closed set of capabilities §12's pipeline identifies in a task.
 *
 * The eight names are §12's own: the base examples name filesystem, grep, bash and
 * memory search; the on-demand examples name GitHub, deployment, Discord and
 * database-specialised tools. Nothing is invented and nothing is merged — `grep` is
 * its own capability here because §12 lists it beside `filesystem`, and merging
 * them would make a filesystem-only task look like a search task.
 *
 * ORDER IS PART OF THE CONTRACT: it is the order `requiredCapabilities` returns
 * capabilities in, so the declaration order and the output order cannot disagree.
 */
export const CAPABILITIES = Object.freeze([
  "filesystem",
  "grep",
  "shell",
  "memory",
  "github",
  "deployment",
  "messaging",
  "database",
] as const);
export type Capability = (typeof CAPABILITIES)[number];

/** Total membership test. Never throws, for any input. */
export function isCapability(value: unknown): value is Capability {
  return typeof value === "string" && (CAPABILITIES as readonly string[]).includes(value);
}

/**
 * The keywords that identify each capability in a task, lower-case and whole-word.
 *
 * A table rather than a model, and that is a deliberate limit: §12's pipeline is
 * `task -> identify required capabilities`, and doing it lexically is what makes the
 * step deterministic, dependency-free and unit-testable — §25 forbids a mandatory
 * local model, and a hosted classifier would make this module's output depend on a
 * network call. The cost is honest and stated: a task that asks for a capability in
 * words this table does not hold gets that capability MISSING rather than wrongly
 * present, which fails toward withholding a tool, not toward flooding the prompt.
 * Both directions are tested.
 *
 * Whole-word only, matched against `tokenizeQuery`, so `read` does not fire on
 * `thread` and `bash` does not fire inside another word.
 */
export const CAPABILITY_KEYWORDS: Readonly<Record<Capability, readonly string[]>> = Object.freeze({
  filesystem: Object.freeze([
    "file",
    "files",
    "filesystem",
    "directory",
    "folder",
    "path",
    "rename",
    "copy",
    "write",
    "edit",
    "move",
    "tree",
  ]),
  grep: Object.freeze(["grep", "regex", "regexp", "pattern", "matches", "search", "find", "locate", "ripgrep"]),
  shell: Object.freeze([
    "bash",
    "shell",
    "command",
    "script",
    "exec",
    "execute",
    "run",
    "terminal",
    "cli",
    "npm",
  ]),
  memory: Object.freeze([
    "memory",
    "remember",
    "recall",
    "forget",
    "knowledge",
    "snapshot",
    "session",
    "context",
    "notes",
  ]),
  github: Object.freeze([
    "github",
    "pull",
    "pr",
    "issue",
    "repo",
    "repository",
    "commit",
    "review",
    "merge",
    "branch",
  ]),
  deployment: Object.freeze([
    "deploy",
    "deployment",
    "release",
    "rollout",
    "ship",
    "staging",
    "production",
    "hosting",
    "ci",
    "pipeline",
  ]),
  messaging: Object.freeze([
    "discord",
    "chat",
    "message",
    "channel",
    "notify",
    "announce",
    "post",
    "slack",
    "dm",
  ]),
  database: Object.freeze([
    "database",
    "db",
    "sql",
    "query",
    "postgres",
    "postgresql",
    "mysql",
    "sqlite",
    "redis",
    "migration",
    "schema",
    "table",
  ]),
});

/* ========================================================================== */
/* §12 the tool catalogue — metadata only, no handlers, no schemas            */
/* ========================================================================== */

/**
 * §12's three classes. A tool's class says HOW it gets into a prompt, which is the
 * only thing this module decides.
 *
 *   "always"     — in every prompt. §12's four base tools.
 *   "deferred"   — in the prompt only when its capability was identified in the
 *                  task. §12's github / deployment / discord examples.
 *   "searchable" — deferred AND reachable through the query->tool resolution step.
 *                  §12's "database-specialised tools".
 */
export type ToolClass = "always" | "deferred" | "searchable";

/** One tool, as metadata. There is deliberately nothing executable here. */
export interface ToolMetadata {
  /**
   * Unique, stable, host-agnostic. `memory_search` is the one name in this whole
   * module that also exists in the shipped MCP registry; nothing else here does.
   */
  name: string;
  /** The §12 capability this tool serves. */
  capability: Capability;
  class: ToolClass;
  /** One line, for a caller rendering the exposure. Never model prose. */
  description: string;
  /** Lower-case whole words the query->tool step scores on. */
  keywords: readonly string[];
}

function tool(input: ToolMetadata): ToolMetadata {
  return Object.freeze({ ...input, keywords: Object.freeze([...input.keywords]) });
}

/**
 * §12's base examples, VERBATIM as tool names: `filesystem`, `grep`, `bash`, and
 * `memory search` (spelled `memory_search`, which is how the shipped MCP registry
 * spells it).
 *
 * `memory_search` is the load-bearing entry: it is the ONLY name in this module
 * that also exists in `src/mcp/tools.ts`, and that is the point. §12's base set is
 * satisfiable with ZERO new MCP tools, because the one memory tool §12 asks for is
 * already registered. A test asserts the intersection of `BASE_TOOLS`' names with
 * `TOOL_NAMES` is exactly `["memory_search"]` — one existing tool, no additions —
 * and that the independent codebase map entry does not change the memory tool contract.
 */
export const BASE_TOOLS: readonly ToolMetadata[] = Object.freeze([
  tool({
    name: "filesystem",
    capability: "filesystem",
    class: "always",
    description: "read, create, move and list files and directories",
    keywords: ["file", "files", "read", "write", "edit", "path", "directory", "rename"],
  }),
  tool({
    name: "grep",
    capability: "grep",
    class: "always",
    description: "search file contents by pattern or regular expression",
    keywords: ["grep", "search", "pattern", "regex", "find", "locate"],
  }),
  tool({
    name: "bash",
    capability: "shell",
    class: "always",
    description: "run a shell command or script",
    keywords: ["bash", "shell", "command", "script", "run", "terminal"],
  }),
  tool({
    name: "memory_search",
    capability: "memory",
    class: "always",
    description: "search this project's long-term memory (already an MCP tool)",
    keywords: ["memory", "recall", "remember", "knowledge"],
  }),
]);

/**
 * §12's on-demand examples: `GitHub`, `deployment`, `Discord`, plus the
 * database-specialised tools that make the "searchable" class non-empty.
 *
 * The three `deferred` entries are exposed by CAPABILITY alone: a task naming
 * github gets `github` without anybody describing the tool. The four `searchable`
 * entries need a second, stronger step — a query that actually matches them —
 * because "use a database" is common and four interchangeable database tools in one
 * prompt is the thing §12 exists to avoid.
 */
export const DEFERRED_TOOLS: readonly ToolMetadata[] = Object.freeze([
  tool({
    name: "github",
    capability: "github",
    class: "deferred",
    description: "read and act on a GitHub repository: issues, pull requests, reviews",
    keywords: ["github", "pull", "pr", "issue", "repo", "review", "commit"],
  }),
  tool({
    name: "deployment",
    capability: "deployment",
    class: "deferred",
    description: "deploy, release or roll back an application",
    keywords: ["deploy", "deployment", "release", "rollout", "staging", "production"],
  }),
  tool({
    name: "discord",
    capability: "messaging",
    class: "deferred",
    description: "post a message to a Discord channel or user",
    keywords: ["discord", "message", "channel", "post", "notify"],
  }),
  tool({
    name: "postgres_query",
    capability: "database",
    class: "searchable",
    description: "run a read query against PostgreSQL",
    keywords: ["postgres", "postgresql", "sql", "query", "table"],
  }),
  tool({
    name: "mysql_query",
    capability: "database",
    class: "searchable",
    description: "run a read query against MySQL",
    keywords: ["mysql", "sql", "query", "table"],
  }),
  tool({
    name: "sqlite_query",
    capability: "database",
    class: "searchable",
    description: "run a read query against a SQLite file",
    keywords: ["sqlite", "sql", "query", "db", "file"],
  }),
  tool({
    name: "redis_command",
    capability: "database",
    class: "searchable",
    description: "read keys and values from Redis",
    keywords: ["redis", "key", "cache", "value", "ttl"],
  }),
]);

/** Every tool in the catalogue: the base set followed by the on-demand set. */
export const TOOL_CATALOGUE: readonly ToolMetadata[] = Object.freeze([...BASE_TOOLS, ...DEFERRED_TOOLS]);

/**
 * The `searchable` subset of {@link DEFERRED_TOOLS}.
 *
 * Derived from the catalogue rather than restated, so a tool cannot be searchable in
 * one table and not in the other. Non-vacuous by construction: four entries, which
 * is what makes the empty-result case in `searchTools` reachable.
 */
export const SEARCHABLE_TOOLS: readonly ToolMetadata[] = Object.freeze(
  TOOL_CATALOGUE.filter((entry) => entry.class === "searchable"),
);

/* ========================================================================== */
/* §12 step 2 — identify required capabilities                                 */
/* ========================================================================== */

/**
 * §12's middle step: which capabilities does this task require?
 *
 * PURE, DETERMINISTIC and lexically grounded: lower-case whole-word tokens from
 * `tokenizeQuery`, tested against {@link CAPABILITY_KEYWORDS}. The result is ordered
 * by `CAPABILITIES` declaration rather than by match order, so the same set of
 * capabilities always arrives in the same sequence regardless of how the task words
 * them.
 *
 * The empty answer is a real answer — an empty array, meaning "this task identifies no
 * capability beyond the base set" — and it is the direction §12 wants: with nothing
 * identified, {@link exposeTools} still exposes the four always-available tools and
 * withholds everything else.
 *
 * A caller that knows better can pass `extra`; they are UNIONed with the lexical
 * result, never substituted for it, so a supplied capability can only add exposure.
 */
export function requiredCapabilities(task: string, extra?: readonly string[]): Capability[] {
  const found = new Set<Capability>();
  const tokens = tokenizeQuery(typeof task === "string" ? task : "").map((token) => token.toLowerCase());
  for (const token of tokens) {
    for (const capability of CAPABILITIES) {
      if (CAPABILITY_KEYWORDS[capability].includes(token)) found.add(capability);
    }
  }
  if (Array.isArray(extra)) {
    for (const candidate of extra) {
      if (isCapability(candidate)) found.add(candidate);
    }
  }
  return Object.freeze(CAPABILITIES.filter((capability) => found.has(capability)));
}

/* ========================================================================== */
/* §12 step 3a — the query -> tool resolution step                            */
/* ========================================================================== */

/** Why a search returned what it returned. Closed, so a caller can branch on it. */
export const TOOL_SEARCH_REASONS = Object.freeze([
  /** The query has no searchable term at all ("????"). */
  "ALL_TERMS_EMPTY",
  /** The task identified no capability that any searchable tool serves. */
  "NO_SEARCHABLE_CAPABILITY",
  /** Terms were present, none matched a searchable tool's keywords. */
  "NO_TERM_MATCH",
  /** At least one tool cleared the threshold. */
  "MATCHED",
] as const);
export type ToolSearchReason = (typeof TOOL_SEARCH_REASONS)[number];

/** One ranked hit. `score` is an integer count of distinct matched keywords. */
export interface ToolSearchHit {
  name: string;
  capability: Capability;
  /** Number of distinct query keywords the tool matched. Never negative. */
  score: number;
  /** The keywords that matched, in catalogue order. */
  matched_keywords: string[];
}

/** The result of one query->tool search. `reason` is always populated. */
export interface ToolSearchResult {
  query: string;
  hits: ToolSearchHit[];
  /** How many searchable tools were eligible given the identified capabilities. */
  pool_size: number;
  reason: ToolSearchReason;
}

/**
 * The minimum keyword matches a searchable tool needs to be exposed.
 *
 * ONE is deliberate. §12's whole point is that "use the database" must not put four
 * database tools in the prompt, so a task that says `sql` gets exactly the tools
 * whose keywords include `sql` — and if two databases both claim `sql`, the tie is
 * broken by name order and both are exposed, because a host that cannot say which
 * database is meant has no reason to hide either. Raising this to 2 would make a
 * two-word query like "postgres query" match nothing at all, which is the
 * silent-empty failure this module exists to avoid.
 */
export const TOOL_SEARCH_MIN_SCORE = 1;

/**
 * Resolve a query to the searchable tools it names. DETERMINISTIC.
 *
 * SCORING, stated so it can be checked: for each eligible searchable tool the score
 * is the number of DISTINCT lower-cased query tokens present in its keyword list.
 * Ranking is `(score DESC, name ASC)` — a total order, because names are unique, so
 * there is never a tie the caller has to break. Two identical queries produce two
 * identical result objects, byte for byte.
 *
 * RESTRICTED TO THE `searchable` CLASS on purpose. `deferred` tools are reached by
 * capability in `exposeTools` and are not searchable here, because letting a keyword
 * search pull in `discord` would defeat the pipeline's own ordering: a tool
 * discoverable by any stray word is discoverable too easily.
 */
export function searchTools(
  query: string,
  options: { capabilities?: readonly Capability[] } = {},
): ToolSearchResult {
  const text = typeof query === "string" ? query : "";
  const tokens = tokenizeQuery(text).map((token) => token.toLowerCase());
  const distinct = [...new Set(tokens)];

  const capabilities = Array.isArray(options?.capabilities)
    ? options.capabilities.filter(isCapability)
    : requiredCapabilities(text);

  const pool = SEARCHABLE_TOOLS.filter((entry) => capabilities.includes(entry.capability));

  if (distinct.length === 0) {
    return Object.freeze({
      query: text,
      hits: Object.freeze([]) as ToolSearchHit[],
      pool_size: pool.length,
      reason: "ALL_TERMS_EMPTY" as const,
    });
  }
  if (pool.length === 0) {
    return Object.freeze({
      query: text,
      hits: Object.freeze([]) as ToolSearchHit[],
      pool_size: 0,
      reason: "NO_SEARCHABLE_CAPABILITY" as const,
    });
  }

  const scored = pool.map((entry) => {
    const matched_keywords = entry.keywords.filter((keyword) => distinct.includes(keyword));
    return {
      name: entry.name,
      capability: entry.capability,
      score: matched_keywords.length,
      matched_keywords,
    };
  });

  const hits = scored
    .filter((hit) => hit.score >= TOOL_SEARCH_MIN_SCORE)
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return Object.freeze({
    query: text,
    hits: Object.freeze(hits) as ToolSearchHit[],
    pool_size: pool.length,
    reason: hits.length === 0 ? ("NO_TERM_MATCH" as const) : ("MATCHED" as const),
  });
}

/* ========================================================================== */
/* §12 the exposure verdict                                                    */
/* ========================================================================== */

/**
 * Why a tool was withheld. Closed, so "it is not in the prompt" is always
 * explained.
 */
export const WITHHELD_REASONS = Object.freeze([
  /** The task identified no capability this tool serves. */
  "CAPABILITY_NOT_IDENTIFIED",
  /** The capability was identified but the query->tool search found nothing. */
  "NO_SEARCH_MATCH",
] as const);
export type WithheldReason = (typeof WITHHELD_REASONS)[number];

/** One exposed tool. */
export interface ExposedTool {
  name: string;
  capability: Capability;
  class: ToolClass;
  /** How this tool earned its place in the prompt. */
  via: "always" | "capability" | "query";
  /**
   * Whether the host's plugin config classifies this name as read-only
   * (`resolveConfig().readOnlyTools`). A REPORT, not a policy: it says which exposed
   * tools are the cheap non-mutating ones, read from the plugin's own table rather
   * than from a second declaration of it here.
   */
  read_only: boolean;
}

/** One withheld tool, always with a reason. */
export interface WithheldTool {
  name: string;
  capability: Capability;
  class: ToolClass;
  reason: WithheldReason;
}

/** Everything §12's pipeline decided, in one value. */
export interface ToolExposure {
  /** The task, echoed. */
  task: string;
  /** §12 step 2's output, in `CAPABILITIES` order. */
  capabilities: readonly Capability[];
  /** The tools that go in the prompt, in catalogue order. */
  exposed: readonly ExposedTool[];
  /** Everything else the catalogue holds, each with a reason. */
  withheld: readonly WithheldTool[];
  /** The query->tool report(s) behind the searchable decisions. */
  searched: readonly ToolSearchResult[];
  /** Tool names only, which is what most callers wire into a prompt. */
  prompt: readonly string[];
  /** True when a searchable capability was identified and the search found nothing. */
  no_search_match: boolean;
}

/**
 * Where the effective catalogue came from and what happened when the injected
 * source could not be used. Both fields exist so §23 is observable rather than
 * claimed.
 */
export interface CatalogueSourceReport {
  /** "builtin" — the frozen catalogue. "injected" — the caller's list was used. */
  origin: "builtin" | "injected";
  /** True when the caller's source was unusable and the fallback stood in. */
  degraded: boolean;
  /** `null`, or the closed reason the injected source could not be used. */
  degraded_reason: "SOURCE_ABSENT" | "SOURCE_THREW" | "SOURCE_MALFORMED" | null;
  /** The error message when the source threw or was malformed; `null` otherwise. */
  cause: string | null;
  /** How many tools the effective catalogue holds. */
  size: number;
}

/** Options for {@link exposeTools}. Every one is optional and none is a clock. */
export interface ExposeToolsOptions {
  /**
   * THE INJECTABLE CATALOGUE SOURCE, and the §23 seam.
   *
   * A FUNCTION, not a value: "absent" and "throws" are two different failures and a
   * value can express only the first. When it returns a non-array, or an array with
   * no usable entry, the source is MALFORMED. In every failure case the frozen
   * builtin catalogue stands in and `degraded` is true, so the normal path
   * continues.
   */
  catalogue?: (() => readonly ToolMetadata[]) | undefined;
  /** Extra capabilities to union into step 2. Cannot remove what was identified. */
  capabilities?: readonly string[] | undefined;
  /**
   * The plugin config used for the `read_only` report. Defaults to
   * `resolveConfig({ env: {} })`, which is pure. Inject it to control the list.
   */
  config?: PluginConfig | undefined;
}

/** Total, never-throwing check that a candidate really is a tool record. */
function isToolMetadata(value: unknown): value is ToolMetadata {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<ToolMetadata>;
  return (
    typeof candidate.name === "string" &&
    candidate.name.trim() !== "" &&
    isCapability(candidate.capability) &&
    (candidate.class === "always" || candidate.class === "deferred" || candidate.class === "searchable")
  );
}

/**
 * Resolve the catalogue to use and describe how it was chosen.
 *
 * Split out of `exposeTools` so the §23 decision is ONE piece of code with ONE
 * place to be wrong, and so a host can ask "did my catalogue get used, and if not,
 * why not?" without parsing an exposure.
 */
function resolveCatalogue(options: ExposeToolsOptions): {
  catalogue: readonly ToolMetadata[];
  report: CatalogueSourceReport;
} {
  const builtin: CatalogueSourceReport = {
    origin: "builtin",
    degraded: false,
    degraded_reason: null,
    cause: null,
    size: TOOL_CATALOGUE.length,
  };
  const source = options?.catalogue;

  // Absent is NOT a degradation: the frozen catalogue is this module's own default,
  // which is what "no injected source" means.
  if (source === undefined) return Object.freeze({ catalogue: TOOL_CATALOGUE, report: builtin });

  if (typeof source !== "function") {
    return Object.freeze({
      catalogue: TOOL_CATALOGUE,
      report: Object.freeze({
        ...builtin,
        degraded: true,
        degraded_reason: "SOURCE_MALFORMED" as const,
        cause: `catalogue must be a function returning ToolMetadata[], received ${typeof source}`,
      }),
    });
  }

  let supplied: unknown;
  try {
    supplied = source();
  } catch (error) {
    return Object.freeze({
      catalogue: TOOL_CATALOGUE,
      report: Object.freeze({
        ...builtin,
        degraded: true,
        degraded_reason: "SOURCE_THREW" as const,
        cause: error instanceof Error ? error.message : String(error),
      }),
    });
  }

  if (!Array.isArray(supplied)) {
    return Object.freeze({
      catalogue: TOOL_CATALOGUE,
      report: Object.freeze({
        ...builtin,
        degraded: true,
        degraded_reason: "SOURCE_MALFORMED" as const,
        cause: `the catalogue source returned ${supplied === null ? "null" : typeof supplied}, not an array`,
      }),
    });
  }

  const usable = supplied.filter(isToolMetadata);
  if (usable.length === 0) {
    return Object.freeze({
      catalogue: TOOL_CATALOGUE,
      report: Object.freeze({
        ...builtin,
        degraded: true,
        degraded_reason: "SOURCE_MALFORMED" as const,
        cause: "the injected catalogue held no usable ToolMetadata entries",
      }),
    });
  }

  return Object.freeze({
    catalogue: Object.freeze(usable),
    report: Object.freeze({ origin: "injected", degraded: false, degraded_reason: null, cause: null, size: usable.length }),
  });
}

/**
 * §12's whole pipeline as one pure function:
 * `task -> identify required capabilities -> expose only relevant tools`.
 *
 * THE STEPS, IN ORDER, EACH INSPECTABLE IN THE RESULT:
 *   1. `requiredCapabilities(task, options.capabilities)` -> `capabilities`.
 *   2. `searchTools(task, {capabilities})` over the searchable class -> `searched`.
 *   3. classify every catalogue tool as exposed or withheld -> `exposed`/`withheld`.
 *
 * WHY A `deferred` TOOL IS EXPOSED BY CAPABILITY AND A `searchable` ONE IS NOT:
 * "use a database" identifies the `database` capability, and exposing all four
 * interchangeable database tools on that alone is the flood §12 is written against.
 * So a `searchable` tool must additionally be NAMED by the query. A `deferred` tool
 * does not have to be, because §12's deferred examples are distinct enough by
 * capability that there is nothing to disambiguate.
 *
 * WHAT CANNOT HAPPEN HERE: no tool is registered, no schema is fetched, nothing is
 * executed, and no clock is read. The entire output is a decision about a list of
 * names.
 */
export function exposeTools(
  task: string,
  options: ExposeToolsOptions = {},
): ToolExposure & { catalogue_report: CatalogueSourceReport } {
  const text = typeof task === "string" ? task : "";
  const { catalogue, report } = resolveCatalogue(options);

  // --- §12 step 2: identify required capabilities. ---
  const capabilities = requiredCapabilities(text, options?.capabilities);

  // --- §12 step 2b: the query -> tool resolution, once, over the searchable class. ---
  const searched: ToolSearchResult[] = [searchTools(text, { capabilities })];

  const readOnlySet = new Set<string>(
    (options?.config ?? resolveConfig({ env: {} })).readOnlyTools.map((name) => name.toLowerCase()),
  );

  const exposed: ExposedTool[] = [];
  const withheld: WithheldTool[] = [];

  for (const entry of catalogue) {
    const needed = capabilities.includes(entry.capability);
    if (entry.class === "always") {
      exposed.push({
        name: entry.name,
        capability: entry.capability,
        class: entry.class,
        via: "always",
        read_only: readOnlySet.has(entry.name.toLowerCase()),
      });
      continue;
    }
    if (!needed) {
      withheld.push({
        name: entry.name,
        capability: entry.capability,
        class: entry.class,
        reason: "CAPABILITY_NOT_IDENTIFIED",
      });
      continue;
    }
    if (entry.class === "searchable") {
      const hit = searched[0]?.hits.find((candidate) => candidate.name === entry.name);
      if (hit === undefined) {
        withheld.push({
          name: entry.name,
          capability: entry.capability,
          class: entry.class,
          reason: "NO_SEARCH_MATCH",
        });
        continue;
      }
    }
    exposed.push({
      name: entry.name,
      capability: entry.capability,
      class: entry.class,
      via: entry.class === "searchable" ? "query" : "capability",
      read_only: readOnlySet.has(entry.name.toLowerCase()),
    });
  }

  const noSearchMatch = capabilities.includes("database") && (searched[0]?.hits.length ?? 0) === 0;

  return Object.freeze({
    task: text,
    capabilities,
    exposed: Object.freeze(exposed) as readonly ExposedTool[],
    withheld: Object.freeze(withheld) as readonly WithheldTool[],
    searched: Object.freeze(searched) as readonly ToolSearchResult[],
    prompt: Object.freeze(exposed.map((entry) => entry.name)) as readonly string[],
    no_search_match: noSearchMatch,
    catalogue_report: report,
  });
}

/**
 * The read-only tool names this layer reports, straight from the plugin's own
 * resolution. Exported so the agreement between this module and
 * `src/plugin/config.ts` is a value a test can compare rather than a claim in a
 * comment.
 */
export function readOnlyToolNames(config?: PluginConfig): readonly string[] {
  return Object.freeze([...(config ?? resolveConfig({ env: {} })).readOnlyTools]);
}
