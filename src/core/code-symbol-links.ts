import { getCodebaseFile, getCodebaseMapStats, findCodebaseSymbol } from "./codebase-map.ts";

export type CodeSymbolLinkState = "current" | "stale" | "ambiguous" | "unresolved";

export interface CodeSymbolReference {
  path?: unknown;
  symbol?: unknown;
  line?: unknown;
  column?: unknown;
  evidence?: string;
}

export interface CodeSymbolLink {
  state: CodeSymbolLinkState;
  path: string | null;
  symbol: string | null;
  line: number | null;
  candidate_count: number;
  reason: string;
  provenance: {
    basis: string;
    root_key?: string;
    analyzer_version?: string;
    refreshed_at?: string | null;
  };
  candidates?: Array<{ path: string; symbol: string; line_start: number; line_end: number }>;
}

const MAX_REFS = 8;
const MAX_CANDIDATES = 8;

function cleanPath(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const path = value.trim().replace(/\\/g, "/").replace(/^\.\//u, "");
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path) || path.split("/").some((part) => part === ".." || part === "")) return null;
  return path;
}

function cleanSymbol(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, 200);
}

function cleanLine(value: unknown): number | null {
  const line = typeof value === "number" ? value : typeof value === "string" && /^\d+$/u.test(value.trim()) ? Number(value) : NaN;
  return Number.isSafeInteger(line) && line > 0 && line <= 10_000_000 ? line : null;
}

function mapMeta(root: string, cacheDir?: string): { current: boolean; rootKey?: string; analyzerVersion?: string; refreshedAt?: string | null; reason: string } {
  try {
    const stats = getCodebaseMapStats(root, { cacheDir, verifyFreshness: true });
    const index = stats.index && typeof stats.index === "object" ? stats.index as Record<string, unknown> : {};
    const check = stats.freshness_check && typeof stats.freshness_check === "object" ? stats.freshness_check as Record<string, unknown> : {};
    const current = check.freshness === "current_at_check" && Number(check.changed_or_unindexed_files ?? 1) === 0;
    return {
      current,
      rootKey: typeof index.root_key === "string" ? index.root_key : undefined,
      analyzerVersion: typeof index.analyzer_version === "string" ? index.analyzer_version : undefined,
      refreshedAt: typeof index.refreshed_at === "string" ? index.refreshed_at : null,
      reason: current ? "current_at_check" : String(check.freshness ?? "freshness_unavailable"),
    };
  } catch {
    return { current: false, reason: "map_unavailable" };
  }
}

function provenance(meta: ReturnType<typeof mapMeta>, basis: string): CodeSymbolLink["provenance"] {
  return { basis, ...(meta.rootKey === undefined ? {} : { root_key: meta.rootKey }), ...(meta.analyzerVersion === undefined ? {} : { analyzer_version: meta.analyzerVersion }), refreshed_at: meta.refreshedAt };
}

function unresolved(meta: ReturnType<typeof mapMeta>, reason: string, ref: CodeSymbolReference, state: CodeSymbolLinkState = "unresolved"): CodeSymbolLink {
  return { state, path: cleanPath(ref.path), symbol: cleanSymbol(ref.symbol), line: cleanLine(ref.line), candidate_count: 0, reason, provenance: provenance(meta, String(ref.evidence ?? "explicit source reference")) };
}

/** Resolve explicit source references against the current, project-scoped map. */
export function resolveCodeSymbolLinks(root: string, references: readonly CodeSymbolReference[], options: { cacheDir?: string; maxReferences?: number } = {}): CodeSymbolLink[] {
  const meta = mapMeta(root, options.cacheDir);
  return references.slice(0, Math.min(MAX_REFS, Math.max(1, options.maxReferences ?? MAX_REFS))).map((ref) => {
    const path = cleanPath(ref.path);
    const symbol = cleanSymbol(ref.symbol);
    const line = cleanLine(ref.line);
    if (path === null) return unresolved(meta, "invalid_or_missing_relative_path", ref);
    if (!meta.current) return unresolved(meta, "map_not_current", { ...ref, path }, "stale");
    try {
      const file = getCodebaseFile(root, path, { cacheDir: options.cacheDir, limit: 20 });
      const details = file.file && typeof file.file === "object" ? file.file as Record<string, unknown> : {};
      const symbols = Array.isArray(details.symbols) ? details.symbols.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
      let candidates = symbols.filter((item) => symbol === null || String(item.name ?? "").toLowerCase() === symbol.toLowerCase());
      if (line !== null) candidates = candidates.filter((item) => line >= Number(item.line_start ?? 0) && line <= Number(item.line_end ?? 0));
      if (symbol === null && line === null) {
        return { state: "current", path, symbol: null, line: null, candidate_count: 0, reason: "explicit_current_file_reference", provenance: provenance(meta, String(ref.evidence ?? "explicit source reference")) };
      }
      const bounded = candidates.slice(0, MAX_CANDIDATES).map((item) => ({ path, symbol: String(item.name ?? ""), line_start: Number(item.line_start ?? 0), line_end: Number(item.line_end ?? 0) }));
      if (candidates.length === 1) {
        const item = candidates[0]!;
        return { state: "current", path, symbol: String(item.name ?? symbol ?? ""), line: line ?? Number(item.line_start ?? 0), candidate_count: 1, reason: "unambiguous_current_symbol_reference", provenance: provenance(meta, String(ref.evidence ?? "explicit source reference")) };
      }
      if (candidates.length > 1) return { state: "ambiguous", path, symbol, line, candidate_count: candidates.length, reason: "multiple_current_symbol_matches", provenance: provenance(meta, String(ref.evidence ?? "explicit source reference")), candidates: bounded };
      return unresolved(meta, "current_symbol_or_location_not_found", { ...ref, path, symbol, line });
    } catch {
      return unresolved(meta, "current_path_not_found_or_invalid", { ...ref, path, symbol, line });
    }
  });
}

/** Extract bounded stack/source locations; these remain candidates until unique. */
export function extractSourceReferences(text: string, limit = 4): CodeSymbolReference[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const refs: CodeSymbolReference[] = [];
  const seen = new Set<string>();
  const pattern = /(?:^|[\s([{"'])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?/gu;
  let match: RegExpExecArray | null;
  while (refs.length < Math.min(4, Math.max(1, limit)) && (match = pattern.exec(text.slice(0, 8_000))) !== null) {
    const path = cleanPath(match[1]);
    const line = cleanLine(match[2]);
    if (path === null || line === null) continue;
    const key = `${path}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ path, line, evidence: "stack_trace_source_location" });
  }
  return refs;
}

export function resolveStackSourceLocations(root: string, text: string, limit = 4, options: { cacheDir?: string } = {}): CodeSymbolLink[] {
  return resolveCodeSymbolLinks(root, extractSourceReferences(text, limit), options);
}
