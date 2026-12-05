/**
 * §13 PROMPT CANONICALIZATION / PROMPT CACHING PREPARATION
 * (SPEC-3.0-CLUSTER.md §4 order 14).
 *
 * WHAT §13 ASKS FOR, INCLUDING THE PART THAT IS EASY TO LIE ABOUT
 * ----------------------------------------------------------------
 * §13 is six lines of split and five lines of responsibility:
 *
 *     STATIC PREFIX                DYNAMIC SUFFIX
 *     ----------------             ----------------
 *     system rules                 current task
 *     stable project instructions  new tool results
 *     stable tool schemas          temporary context
 *     stable memory
 *
 *   BlackBird's job: keep the prefix stable; compute a hash / cache identity;
 *   do NOT mix static and dynamic content; reuse locally available context
 *   state; expose `prompt_cache = supported / unsupported / unknown`.
 *
 *   Do NOT promise a server-side KV cache where the provider does not provide one.
 *
 * That last sentence is the whole design of this file, and it is also why
 * {@link cacheIdentity} is NOT called `cacheKey` and does not return a field
 * called `hit`. See THE LOCAL/PROVIDER SPLIT below.
 *
 * THE STRUCTURAL ENFORCEMENT OF "NEVER MIXED" (three layers, all three tested)
 * --------------------------------------------------------------------------
 * Layer 1 - TYPES. `StaticSegment.kind` is a `StaticSegmentKind` and
 * `DynamicSegment.kind` is a `DynamicSegmentKind`; the two are disjoint closed
 * unions and a segment from one cannot be passed where the other is expected.
 *
 * Layer 2 - RUNTIME. Node 24 type-stripping PARSES TypeScript and does NOT
 * type-check it (see the gap note at the footer of this file), so layer 1 alone
 * would be documentation. `canonicalize()` re-checks every kind against BOTH
 * closed vocabularies and refuses with `PROMPT_INTERLEAVE_REFUSED` if a dynamic
 * kind appears in `static_segments` (or the reverse). That refusal is the test
 * that fails if somebody puts a dynamic element inside the prefix.
 *
 * Layer 3 - RENDERING. The packet has TWO separate string fields,
 * `static_prefix` and `dynamic_suffix`, and no field holds a single flattened
 * mixed list. `wire_text` is the ONLY concatenation, and it is
 * `static_prefix + separator + dynamic_suffix` by construction - a prefix can
 * never follow a suffix. The test walks the rendered bytes and checks every
 * static segment's characters precede every dynamic segment's characters,
 * independently of this module's own helpers.
 *
 * WHY A SEGMENT MAY APPEAR AT MOST ONCE PER KIND
 * ----------------------------------------------
 * §13's first BlackBird duty is to KEEP THE PREFIX STABLE. Prefix stability
 * means the same project produces the same bytes, and the cheapest way to break
 * that is to let two segments of the same kind be ordered by whichever array the
 * caller happened to build. So a kind may appear at most once, and the kinds are
 * emitted in §13's own order. Two same-kind segments are a typed refusal
 * (`PROMPT_SEGMENT_DUPLICATE`), not a silent merge, and the caller concatenates
 * them. The test asserts all 4! = 24 permutations of a four-segment static input
 * render byte-identical prefixes.
 *
 * THE LOCAL/PROVIDER SPLIT - WHY THIS FILE CANNOT CLAIM A CACHE HIT
 * -----------------------------------------------------------------
 * §25 lists "server-side KV claims without actual provider support" as
 * forbidden, and SPEC §5 rule 7 / §26 say the same. On this host nothing has
 * ever contacted a provider: there is no HTTP client, no SDK and no credential,
 * and the shipped registry is all-`unknown` on all four real provider ids for
 * exactly that reason. So this module can compute a digest and NOTHING ELSE.
 *
 * The distinction is made structural rather than documented:
 *
 *   - the value is `kind: "local-prefix-identity"` - a brand, so it cannot be
 *     passed anywhere a provider record is expected;
 *   - the digest is `local_digest`, never `cache_key` / `cache_id` / `etag`;
 *   - `scope: "local-process"` and `covers: "static-prefix-only"` say what the
 *     digest is a digest OF;
 *   - `provider_cache` carries the §17 three-state value VERBATIM, so `unknown`
 *     stays `unknown` and is never quietly read as `unsupported` (nor as
 *     `supported`);
 *   - `provider_cache_hit` is typed `null` and is assigned `null` at every and
 *     only construction site. A caller cannot read it as `true`, because there
 *     is no code path anywhere that can produce a non-null value for it. The test
 *     enforces that by inspecting the source of this file, not by trusting a
 *     comment.
 *
 * Note the strongest tempting case, which the test covers: even when an injected
 * fake adapter DECLARES `prompt_cache: "supported"`, `provider_cache_hit` is
 * still `null`. "The provider can cache" is not "this request was served from
 * cache" - only a provider's own response could establish the second, and there
 * is no path here that reads one.
 *
 * CANONICALIZE WORKS WITH NO CACHING AT ALL
 * -----------------------------------------
 * §13: if the remote provider supports caching, use it; if not, the system must
 * still work. On this host the answer is `unknown` for every provider, so "no
 * caching support" is the DEFAULT path and is the well-tested one.
 * `canonicalize` takes the provider row as an OPTIONAL argument: with no row,
 * with `null`, with an unregistered id, with a malformed row, or with a row
 * whose getters throw, it still returns a complete packet with
 * `provider_capability: null` and a stated reason. Nothing in the packet is
 * conditional on caching.
 *
 * TOKEN ACCOUNTING IS AN ESTIMATE, AND THE FIELD NAME SAYS SO
 * -----------------------------------------------------------
 * There is no tokenizer in this project and §25 forbids adding one, so
 * `estimateTokens` is a documented estimator. The token fields are named
 * `static_tokens_estimated` / `dynamic_tokens_estimated` rather than
 * `static_tokens`, and the packet carries `token_method: TOKENIZER_METHOD` so the
 * limit travels with the number. Never report these as a real token count.
 *
 * PURE: no clock, no database, no randomness, no module-level mutable state, no
 * network. Imports `core/text.ts` and `core/store.ts` for the project's own
 * hashing, serialisation and typed refusals, plus `cluster/tokenizer.ts` and
 * `cluster/provider/**` (SPEC §5 rule 1: cluster -> core is the allowed
 * direction; nothing in `core/` imports this file).
 */

import { capabilityStateOf, normalizeProvider } from "../provider/adapter.ts";
import type { CapabilityState, ProviderCapability } from "../provider/adapter.ts";
import { TOKENIZER_METHOD, estimateTokens } from "../tokenizer.ts";
import { canonicalJson, charCount, sha256Hex } from "../../core/text.ts";
import { fail } from "../../core/store.ts";

/* ========================================================================== */
/* §13 vocabulary: the two closed segment sets, verbatim from the brief         */
/* ========================================================================== */

/**
 * §13's STATIC PREFIX contents, in §13's own order. This array order IS the
 * render order, so the constant doubles as the vocabulary and the ordering rule.
 */
export const STATIC_SEGMENT_KINDS = Object.freeze(["system-rules", "project-instructions", "tool-schemas", "stable-memory"] as const);
export type StaticSegmentKind = (typeof STATIC_SEGMENT_KINDS)[number];

/** §13's DYNAMIC SUFFIX contents, in §13's own order. */
export const DYNAMIC_SEGMENT_KINDS = Object.freeze(["task", "tool-results", "temporary-context"] as const);
export type DynamicSegmentKind = (typeof DYNAMIC_SEGMENT_KINDS)[number];

export type PromptSegmentKind = StaticSegmentKind | DynamicSegmentKind;

/** Membership test for the static vocabulary. Tolerant of any input. */
export function isStaticSegmentKind(value: unknown): value is StaticSegmentKind {
  return typeof value === "string" && (STATIC_SEGMENT_KINDS as readonly string[]).includes(value);
}

/** Membership test for the dynamic vocabulary. Tolerant of any input. */
export function isDynamicSegmentKind(value: unknown): value is DynamicSegmentKind {
  return typeof value === "string" && (DYNAMIC_SEGMENT_KINDS as readonly string[]).includes(value);
}

/**
 * Rendered header per kind. A header is a pure function of the kind, which is
 * why a DYNAMIC header cannot appear inside `static_prefix`: the prefix only
 * ever renders headers drawn from the static table.
 */
const STATIC_HEADERS: Readonly<Record<StaticSegmentKind, string>> = Object.freeze({
  "system-rules": "=== SYSTEM RULES ===",
  "project-instructions": "=== PROJECT INSTRUCTIONS ===",
  "tool-schemas": "=== TOOL SCHEMAS ===",
  "stable-memory": "=== STABLE MEMORY ===",
});

const DYNAMIC_HEADERS: Readonly<Record<DynamicSegmentKind, string>> = Object.freeze({
  task: "=== CURRENT TASK ===",
  "tool-results": "=== TOOL RESULTS ===",
  "temporary-context": "=== TEMPORARY CONTEXT ===",
});

/** All six headers, so a test can prove the wrong side's header never appears. */
export const DYNAMIC_HEADERS_BY_KIND: Readonly<Record<DynamicSegmentKind, string>> = DYNAMIC_HEADERS;
export const STATIC_HEADERS_BY_KIND: Readonly<Record<StaticSegmentKind, string>> = STATIC_HEADERS;

/** What goes between the prefix and the suffix in {@link PromptPacket.wire_text}. */
export const DEFAULT_SEGMENT_SEPARATOR = "\n\n";

/** Typed refusal codes this module raises. Stable, and namespaced away from `META_*`. */
export const PROMPT_ERROR_CODES = [
  "PROMPT_SEGMENT_INVALID",
  "PROMPT_INTERLEAVE_REFUSED",
  "PROMPT_SEGMENT_DUPLICATE",
  "PROMPT_FIELD_INVALID",
] as const;
export type PromptErrorCode = (typeof PROMPT_ERROR_CODES)[number];

/* ========================================================================== */
/* the packet                                                                  */
/* ========================================================================== */

/** One segment of the prefix. `kind` is checked at runtime as well as by type. */
export interface StaticSegment {
  readonly kind: StaticSegmentKind;
  readonly text: string;
}

/** One segment of the suffix. `kind` is checked at runtime as well as by type. */
export interface DynamicSegment {
  readonly kind: DynamicSegmentKind;
  readonly text: string;
}

/** A segment the caller supplied that contributed no bytes, and why. */
export interface DroppedSegment {
  readonly kind: PromptSegmentKind;
  readonly side: "static" | "dynamic";
  readonly reason: "blank-text";
  readonly chars: number;
}

/**
 * The result of {@link canonicalize}. Two text fields, never one.
 *
 * `static_prefix` and `dynamic_suffix` are separate strings because §13's rule is
 * about ORDER and a single flattened field cannot express an ordering guarantee
 * at all. `wire_text` is the concatenation a caller actually sends, and it is
 * `static_prefix + separator + dynamic_suffix` by construction.
 */
export interface PromptPacket {
  /** Brand. Distinguishes this shape from a provider request or a provider record. */
  readonly kind: "prompt-packet";
  /** §13 STATIC PREFIX. Contains static kinds only - enforced, see the header. */
  readonly static_prefix: string;
  /** §13 DYNAMIC SUFFIX. Contains dynamic kinds only - enforced, see the header. */
  readonly dynamic_suffix: string;
  /** `static_prefix + separator + dynamic_suffix`. The only concatenated field. */
  readonly wire_text: string;
  readonly separator: string;
  /** Kept so a caller can see WHICH static kinds were actually present. */
  readonly static_segments: readonly StaticSegment[];
  readonly dynamic_segments: readonly DynamicSegment[];
  /** Supplied-but-empty segments. Never silent. */
  readonly dropped: readonly DroppedSegment[];
  /** §17 registry id the caller named, or `""` when none was named. */
  readonly provider_id: string;
  /** The normalised §17 row, or `null` when there was none to normalise. */
  readonly provider_capability: ProviderCapability | null;
  /** Code points, the project's own character unit (`core/text.ts charCount`). */
  readonly static_chars: number;
  readonly dynamic_chars: number;
  /** ESTIMATES from `estimateTokens`. Named `_estimated` on purpose. */
  readonly static_tokens_estimated: number;
  readonly dynamic_tokens_estimated: number;
  /** The estimator's own honesty string, carried next to the numbers. */
  readonly token_method: typeof TOKENIZER_METHOD;
  /**
   * Always `false`. Not a report - a statement that this shape has no
   * representation for interleaved content. Asserted in the test, and the test's
   * own validator is shown to reject a hand-built packet that claims `true`.
   */
  readonly interleaved: false;
  /** One sentence describing what was rendered. Never empty. */
  readonly reason: string;
}

/** Input to {@link canonicalize}. Both segment arrays are optional. */
export interface CanonicalizeRequest {
  readonly static_segments?: readonly unknown[] | undefined;
  readonly dynamic_segments?: readonly unknown[] | undefined;
  /**
   * A §17 capability row (a `ProviderCapability`, an injected fake, or any loose
   * object). Omit it and the module reports `unknown`; it never consults the
   * registry on its own, because naming a real provider is the caller's decision.
   */
  readonly capability?: unknown;
  /** §17 registry id, for the report only. Never a claim about that provider. */
  readonly provider_id?: unknown;
  readonly separator?: unknown;
}

/* ========================================================================== */
/* the LOCAL cache identity                                                    */
/* ========================================================================== */

/**
 * A digest THIS PROCESS computed over the static prefix it built.
 *
 * READ THE FIELD NAMES AS THE CONTRACT. This is not a provider cache key, not a
 * provider cache entry, and not evidence that any cache was consulted. It is a
 * local fingerprint whose only use is telling two locally-built prefixes apart -
 * which is what makes §13's "keep the prefix stable" measurable.
 *
 * `provider_cache_hit` is typed `null` and constructed as `null` at every site.
 * It exists so the question has a visible, permanently-negative answer rather
 * than no answer at all.
 */
export interface LocalPrefixIdentity {
  /** Brand. Not interchangeable with any provider record or response. */
  readonly kind: "local-prefix-identity";
  /** Local sha256 of the canonical static-prefix description. Never a provider key. */
  readonly local_digest: string;
  readonly digest_algorithm: "sha256";
  /** A digest computed in THIS process, over THIS process's bytes. */
  readonly scope: "local-process";
  /** Digest is over the static prefix only; the suffix is deliberately excluded. */
  readonly covers: "static-prefix-only";
  readonly static_prefix_chars: number;
  readonly provider_id: string;
  /** §17 three-state value, verbatim. `unknown` is never collapsed. */
  readonly provider_cache: CapabilityState;
  /** `true` only when the source actually DECLARED one of the three states. */
  readonly provider_cache_declared: boolean;
  /** ALWAYS `null`. A local digest is not evidence of a provider-side cache hit. */
  readonly provider_cache_hit: null;
  /** The refusal in words, for a log line or a UI. */
  readonly note: string;
}

/** The note every local identity carries. Exported so it cannot be quietly reworded. */
export const LOCAL_IDENTITY_NOTE =
  "LOCAL identity only. This digest was computed by this process over the static prefix it built locally, in order to " +
  "tell two locally-built prefixes apart and to keep the prefix stable. It is NOT a provider cache key, NOT a provider " +
  "cache entry, and NOT evidence that any prompt cache was consulted, created or hit. Establishing a provider-side " +
  "cache hit requires an observation from the provider's own response, and nothing in this repository has ever received " +
  "one: this build has no HTTP client, no provider SDK and no credential (SPEC-3.0-CLUSTER.md §5 rule 7, TASK.md §25 " +
  "'server-side KV claims without actual provider support'). `provider_cache` reports what the provider record " +
  "DECLARES, which is a different question from what happened.";

/** Version tag mixed into the digest input, so the recipe cannot drift silently. */
export const LOCAL_IDENTITY_RECIPE = "blackbird.prompt.static-prefix.v1";

/* ========================================================================== */
/* validation                                                                  */
/* ========================================================================== */

function readProp(target: unknown, key: string): unknown {
  if (target === null || typeof target !== "object") return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    // A hostile or lazy getter on caller input must not take the prompt path
    // down: §23 says a failing dependency never becomes a single point of
    // failure, and a configuration object is exactly that kind of dependency.
    return undefined;
  }
}

interface ClassifiedSegment {
  readonly kind: PromptSegmentKind;
  readonly side: "static" | "dynamic";
  readonly text: string;
}

/**
 * THE INTERLEAVING REFUSAL.
 *
 * The two directions are refused separately so the message says which side was
 * wrong: a dynamic kind in `static_segments` is the case §13 is actually about
 * (a `current task` leaking into the cached prefix), and a static kind in
 * `dynamic_segments` is the mirror mistake.
 */
function refuseInterleave(kind: unknown, side: "static" | "dynamic", index: number, at: string): never {
  const wrongVocabulary = side === "static" ? DYNAMIC_SEGMENT_KINDS : STATIC_SEGMENT_KINDS;
  const wrongSideName = side === "static" ? "DYNAMIC" : "STATIC";
  fail(
    "PROMPT_INTERLEAVE_REFUSED",
    `PROMPT_INTERLEAVE_REFUSED: ${at}[${index}].kind ${JSON.stringify(kind)} belongs to the ${wrongSideName} ` +
      `vocabulary (${wrongVocabulary.join("|")}) but was placed on the ${side} side. TASK.md §13 forbids mixing ` +
      `static and dynamic content: the STATIC PREFIX may hold only ${STATIC_SEGMENT_KINDS.join("|")} and the ` +
      `DYNAMIC SUFFIX only ${DYNAMIC_SEGMENT_KINDS.join("|")}. Refusing rather than emitting an unstable prefix.`,
    { at, index, side, kind: kind === undefined ? null : kind, allowed: [...wrongVocabulary] },
  );
}

/**
 * Validate one side's array and return it in §13 canonical order.
 *
 * Enforced here, in this order, each with its own code:
 *   1. not an array                  -> the side is empty, and it is REPORTED
 *   2. entry not an object           -> PROMPT_SEGMENT_INVALID
 *   3. kind in the OPPOSITE vocabulary -> PROMPT_INTERLEAVE_REFUSED  (§13's rule)
 *   4. kind in neither vocabulary    -> PROMPT_SEGMENT_INVALID
 *   5. text not a string             -> PROMPT_SEGMENT_INVALID
 *   6. text blank after trim         -> dropped and REPORTED, not an error: an
 *      empty tool-result block is ordinary traffic, and refusing it would turn a
 *      normal request into a failure
 *   7. kind already seen             -> PROMPT_SEGMENT_DUPLICATE (prefix stability)
 *
 * The result is ordered by the vocabulary constant, never by input order.
 */
function collect(
  raw: unknown,
  side: "static" | "dynamic",
  at: string,
): { present: ClassifiedSegment[]; dropped: DroppedSegment[]; notes: string[] } {
  const allowed: readonly string[] = side === "static" ? STATIC_SEGMENT_KINDS : DYNAMIC_SEGMENT_KINDS;
  const notes: string[] = [];
  const dropped: DroppedSegment[] = [];
  const present: ClassifiedSegment[] = [];

  if (raw === undefined || raw === null) return { present, dropped, notes };
  if (!Array.isArray(raw)) {
    notes.push(`${at} is ${typeof raw}, not an array; treated as an empty ${side} side`);
    return { present, dropped, notes };
  }

  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index++) {
    const entry: unknown = raw[index];
    if (entry === null || typeof entry !== "object") {
      fail(
        "PROMPT_SEGMENT_INVALID",
        `PROMPT_SEGMENT_INVALID: ${at}[${index}] is ${entry === null ? "null" : typeof entry}, expected an object with { kind, text }`,
        { at, index, received: entry === undefined ? null : entry },
      );
    }
    const kind = readProp(entry, "kind");
    const isStatic = isStaticSegmentKind(kind);
    const isDynamic = isDynamicSegmentKind(kind);
    // Rule 3 before rule 4: a well-formed kind from the WRONG side is the §13
    // violation, and it must not be reported as a mere typo.
    if (side === "static" && isDynamic) refuseInterleave(kind, "static", index, at);
    if (side === "dynamic" && isStatic) refuseInterleave(kind, "dynamic", index, at);
    if (!isStatic && !isDynamic) {
      fail(
        "PROMPT_SEGMENT_INVALID",
        `PROMPT_SEGMENT_INVALID: ${at}[${index}].kind ${JSON.stringify(kind)} is in neither §13 vocabulary ` +
          `(${STATIC_SEGMENT_KINDS.join("|")} for the static side, ${DYNAMIC_SEGMENT_KINDS.join("|")} for the dynamic side)`,
        { at, index, kind: kind === undefined ? null : kind },
      );
    }
    const text = readProp(entry, "text");
    if (typeof text !== "string") {
      fail("PROMPT_SEGMENT_INVALID", `PROMPT_SEGMENT_INVALID: ${at}[${index}].text is ${typeof text}, expected a string`, {
        at,
        index,
        kind,
      });
    }
    if (seen.has(kind)) {
      fail(
        "PROMPT_SEGMENT_DUPLICATE",
        `PROMPT_SEGMENT_DUPLICATE: §13 requires the ${side} side to be stable, so kind ${JSON.stringify(kind)} may ` +
          `appear at most once; ${at}[${index}] repeats it. Concatenate same-kind segments before calling ` +
          `canonicalize rather than relying on array order, because array order is exactly what makes a prefix unstable.`,
        { at, index, kind, side },
      );
    }
    seen.add(kind);

    if (text.trim() === "") {
      dropped.push({ kind, side, reason: "blank-text", chars: charCount(text) });
      notes.push(`${at} kind ${JSON.stringify(kind)} is blank and contributed no bytes`);
      continue;
    }
    present.push({ kind, side, text });
  }

  // Canonical order, never input order.
  present.sort((a, b) => allowed.indexOf(a.kind) - allowed.indexOf(b.kind));
  return { present, dropped, notes };
}

function renderStatic(segments: readonly ClassifiedSegment[]): string {
  return segments
    .map((segment) => `${STATIC_HEADERS[segment.kind as StaticSegmentKind]}\n${segment.text}`)
    .join("\n\n");
}

function renderDynamic(segments: readonly ClassifiedSegment[]): string {
  return segments
    .map((segment) => `${DYNAMIC_HEADERS[segment.kind as DynamicSegmentKind]}\n${segment.text}`)
    .join("\n\n");
}

function separatorOf(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_SEGMENT_SEPARATOR;
  if (typeof value !== "string") {
    fail("PROMPT_FIELD_INVALID", `PROMPT_FIELD_INVALID: separator is ${typeof value}, expected a string`, {
      field: "separator",
    });
  }
  return value;
}

/** Recursively freeze. Used for every object this module hands out. */
export function frozen<T extends object>(value: T): T {
  for (const inner of Object.values(value as Record<string, unknown>)) {
    if (typeof inner === "object" && inner !== null && !Object.isFrozen(inner)) Object.freeze(inner);
  }
  return Object.freeze(value);
}

/** Build the packet. Exported so the test can freeze-check it without canonicalize. */
export function promptPacketOf(request: CanonicalizeRequest = {}): PromptPacket {
  const notes: string[] = [];
  const separator = separatorOf(readProp(request, "separator"));

  const staticSide = collect(readProp(request, "static_segments"), "static", "static_segments");
  const dynamicSide = collect(readProp(request, "dynamic_segments"), "dynamic", "dynamic_segments");
  notes.push(...staticSide.notes, ...dynamicSide.notes);

  const static_prefix = renderStatic(staticSide.present);
  const dynamic_suffix = renderDynamic(dynamicSide.present);
  const dropped: readonly DroppedSegment[] = Object.freeze([...staticSide.dropped, ...dynamicSide.dropped]);

  // The ONLY concatenation in this module. A prefix can never follow a suffix.
  const wire_text = static_prefix === "" ? dynamic_suffix : static_prefix + separator + dynamic_suffix;

  const rawProviderId = readProp(request, "provider_id");
  const provider_id = typeof rawProviderId === "string" ? rawProviderId.trim() : "";

  // Optional, never a lookup. §13's default case on this host is "no row", and it
  // must produce a complete packet rather than a degraded one.
  const rawCapability = readProp(request, "capability");
  const hasCapability = rawCapability !== undefined && rawCapability !== null;
  const provider_capability = hasCapability ? normalizeProvider(rawCapability).adapter : null;
  if (hasCapability && provider_capability === null) {
    notes.push("the supplied capability row could not be normalised; prompt_cache is reported as unknown");
  }

  const static_segments: readonly StaticSegment[] = Object.freeze(
    staticSide.present.map((segment) =>
      Object.freeze({ kind: segment.kind as StaticSegmentKind, text: segment.text }),
    ),
  );
  const dynamic_segments: readonly DynamicSegment[] = Object.freeze(
    dynamicSide.present.map((segment) =>
      Object.freeze({ kind: segment.kind as DynamicSegmentKind, text: segment.text }),
    ),
  );

  const reason =
    notes.length === 0
      ? `static prefix ${static_segments.length} kind(s), dynamic suffix ${dynamic_segments.length} kind(s), ` +
        `${dropped.length} dropped; no provider cache claimed`
      : `static prefix ${static_segments.length} kind(s), dynamic suffix ${dynamic_segments.length} kind(s), ` +
        `${dropped.length} dropped, ${notes.length} note(s); no provider cache claimed`;

  return frozen({
    kind: "prompt-packet",
    static_prefix,
    dynamic_suffix,
    wire_text,
    separator,
    static_segments,
    dynamic_segments,
    dropped,
    provider_id,
    provider_capability,
    static_chars: charCount(static_prefix),
    dynamic_chars: charCount(dynamic_suffix),
    static_tokens_estimated: estimateTokens(static_prefix),
    dynamic_tokens_estimated: estimateTokens(dynamic_suffix),
    token_method: TOKENIZER_METHOD,
    interleaved: false as const,
    reason,
  });
}

/* ========================================================================== */
/* §13 entry points                                                            */
/* ========================================================================== */

/**
 * §13 canonicalization.
 *
 * TOTAL with respect to the optional provider row and the optional segment
 * arrays: it returns a packet for `{}`, for `null`, for arrays of blanks, and for
 * a capability row whose getters throw. It REFUSES - with a typed
 * `BlackBirdError`, never a crash - the four cases in which no honest packet
 * exists: a non-object segment, a kind outside both §13 vocabularies, a
 * non-string text, and a kind on the wrong side.
 *
 * The refusal IS the §13 guarantee. Failing loudly beats emitting a prefix that
 * silently contains a `current task` and therefore changes on every request.
 */
export function canonicalize(request: CanonicalizeRequest = {}): PromptPacket {
  return promptPacketOf(request);
}

/**
 * §13 cache identity: a LOCAL fingerprint of the static prefix.
 *
 * The digest input is exact and re-derivable by any caller:
 *
 *     sha256Hex(canonicalJson({ recipe, separator, static_prefix }))
 *
 * `canonicalJson` is `core/text.ts`'s own deterministic serialiser and
 * `sha256Hex` is `core/text.ts`'s own hash - so this module invents neither a
 * hash nor a serialisation, and the test re-derives the digest with those same
 * two functions instead of trusting this one.
 *
 * Reading `provider_cache` is total and non-throwing for any row at all, because
 * it goes through §17's `capabilityStateOf`. Even `supported` yields
 * `provider_cache_hit: null`: a declaration of capability is not an observation
 * of a hit.
 */
export function cacheIdentity(packet: PromptPacket): LocalPrefixIdentity {
  if (packet === null || typeof packet !== "object" || packet.kind !== "prompt-packet") {
    fail(
      "PROMPT_FIELD_INVALID",
      "cacheIdentity requires a PromptPacket from canonicalize(); the LOCAL identity is computed over a RENDERED " +
        "prefix, not over arbitrary input, because a digest over unrendered input would describe nothing that is sent.",
      { received: packet === null ? "null" : typeof packet },
    );
  }
  const static_prefix = typeof packet.static_prefix === "string" ? packet.static_prefix : "";
  const separator = typeof packet.separator === "string" ? packet.separator : DEFAULT_SEGMENT_SEPARATOR;

  const { state, reason } = readProviderCache(packet);

  return frozen({
    kind: "local-prefix-identity",
    local_digest: sha256Hex(canonicalJson({ recipe: LOCAL_IDENTITY_RECIPE, separator, static_prefix })),
    digest_algorithm: "sha256",
    scope: "local-process",
    covers: "static-prefix-only",
    static_prefix_chars: charCount(static_prefix),
    provider_id: typeof packet.provider_id === "string" ? packet.provider_id : "",
    provider_cache: state,
    provider_cache_declared: state !== "unknown" || packet.provider_capability !== null,
    // The one and only assignment of this field. The test inspects this file's
    // source to prove no other assignment exists.
    provider_cache_hit: null,
    note: `${LOCAL_IDENTITY_NOTE} Source of the capability claim: ${reason}`,
  });
}

/** §17 read of `prompt_cache` for a packet: total, non-throwing, never a lookup. */
function readProviderCache(packet: PromptPacket): { state: CapabilityState; reason: string } {
  const row = packet.provider_capability;
  if (row === null || row === undefined) {
    const id = typeof packet.provider_id === "string" ? packet.provider_id : "";
    return {
      state: "unknown",
      reason:
        id === ""
          ? "no capability row and no provider id were supplied; prompt_cache is unknown because nothing was checked"
          : `provider id ${JSON.stringify(id)} was named but no capability row was supplied; prompt_cache is unknown ` +
            `because nothing was checked`,
    };
  }
  return capabilityStateOf(row, "prompt_cache");
}

/* ========================================================================== */
/* unclosed gap                                                                */
/* ========================================================================== */
/*
 * Node 24 PARSES TypeScript by stripping types; it does NOT type-check, and `tsc`
 * is not available in this repository (`package.json` has zero dependencies and
 * SPEC §5 rule 2 keeps it that way). Therefore:
 *
 *   - layer 1 of the interleave enforcement above - the disjoint `kind` types -
 *     is NOT verified by any tool run in this task;
 *   - layer 2 (the runtime refusal inside `collect`) and layer 3 (the two separate
 *     string fields) ARE verified, by tests, and they are the layers that actually
 *     hold at runtime;
 *   - no claim is made anywhere in this file or its test that the TypeScript types
 *     compile or are internally consistent.
 *
 * The runtime guard is deliberately the stronger of the two for exactly this
 * reason: it is the only layer actually enforced on this host.
 */
