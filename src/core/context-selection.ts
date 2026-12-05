import { createHash } from "node:crypto";

export interface ContextSelectionEntry {
  id: string;
  source: string;
  content: string;
  relevance?: number;
  required?: boolean;
  stage?: number;
}

export interface ContextSelectionOptions {
  maxChars: number;
  maxBytes: number;
  maxEntries?: number;
  followUpBatchSize?: number;
}

export interface ContextSelectionOmission {
  id: string;
  source: string;
  reason: "duplicate_content" | "budget_chars" | "budget_bytes" | "entry_limit";
  fingerprint: string;
}

export interface ContextFollowUpRequest {
  stage: number;
  ids: string[];
}

export interface ContextSelectionResult {
  selected: ContextSelectionEntry[];
  omitted: ContextSelectionOmission[];
  follow_up: ContextFollowUpRequest[];
  metrics: {
    selected_entries: number;
    selected_utf16_code_units: number;
    selected_unicode_code_points: number;
    selected_utf8_bytes: number;
    estimated_input_tokens: number;
    estimated_token_method: "UTF-8 bytes divided by 4; estimate only";
    duplicate_entries: number;
    deferred_entries: number;
    required_budget_overflow: boolean;
  };
}

function boundedLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

function fingerprint(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function relevance(entry: ContextSelectionEntry): number {
  return typeof entry.relevance === "number" && Number.isFinite(entry.relevance) ? entry.relevance : 0;
}

function normalizedEntry(entry: ContextSelectionEntry): ContextSelectionEntry {
  if (typeof entry.id !== "string" || entry.id.trim() === "") throw new Error("context entry id is required");
  if (typeof entry.source !== "string" || entry.source.trim() === "") throw new Error("context entry source is required");
  if (typeof entry.content !== "string") throw new Error("context entry content must be a string");
  return { ...entry, id: entry.id.trim(), source: entry.source.trim() };
}

/**
 * Selects a bounded first context stage while retaining a deterministic list
 * of deferred ids. Required entries are never silently discarded; optional
 * entries are selected by relevance and exact content is emitted once.
 */
export function selectProgressiveContext(entries: readonly ContextSelectionEntry[], options: ContextSelectionOptions): ContextSelectionResult {
  const maxChars = boundedLimit(options.maxChars, 1);
  const maxBytes = boundedLimit(options.maxBytes, 1);
  const maxEntries = boundedLimit(options.maxEntries, Number.MAX_SAFE_INTEGER);
  const batchSize = boundedLimit(options.followUpBatchSize, 4);
  const normalized = entries.map(normalizedEntry);
  const required = normalized.filter((entry) => entry.required === true);
  const optional = normalized
    .filter((entry) => entry.required !== true)
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => relevance(right.entry) - relevance(left.entry) || left.index - right.index || left.entry.id.localeCompare(right.entry));
  const selected: ContextSelectionEntry[] = [];
  const omitted: ContextSelectionOmission[] = [];
  const seen = new Set<string>();
  let chars = 0;
  let bytes = 0;
  let requiredBudgetOverflow = false;
  const add = (entry: ContextSelectionEntry, isRequired: boolean): boolean => {
    const key = fingerprint(entry.content);
    if (seen.has(key)) {
      omitted.push({ id: entry.id, source: entry.source, reason: "duplicate_content", fingerprint: key });
      return false;
    }
    const entryChars = Array.from(entry.content).length;
    const entryBytes = Buffer.byteLength(entry.content, "utf8");
    if (!isRequired && selected.length >= maxEntries) {
      omitted.push({ id: entry.id, source: entry.source, reason: "entry_limit", fingerprint: key });
      return false;
    }
    if (!isRequired && chars + entryChars > maxChars) {
      omitted.push({ id: entry.id, source: entry.source, reason: "budget_chars", fingerprint: key });
      return false;
    }
    if (!isRequired && bytes + entryBytes > maxBytes) {
      omitted.push({ id: entry.id, source: entry.source, reason: "budget_bytes", fingerprint: key });
      return false;
    }
    selected.push(entry);
    seen.add(key);
    chars += entryChars;
    bytes += entryBytes;
    if (isRequired && (chars > maxChars || bytes > maxBytes)) requiredBudgetOverflow = true;
    return true;
  };
  for (const entry of required) add(entry, true);
  for (const item of optional) add(item.entry, false);
  const deferred = omitted.filter((item) => item.reason !== "duplicate_content");
  const followUp: ContextFollowUpRequest[] = [];
  for (let index = 0; index < deferred.length; index += batchSize) {
    followUp.push({ stage: 2 + Math.floor(index / batchSize), ids: deferred.slice(index, index + batchSize).map((item) => item.id) });
  }
  const rendered = selected.map((entry) => entry.content).join("\n");
  const renderedBytes = Buffer.byteLength(rendered, "utf8");
  return {
    selected,
    omitted,
    follow_up: followUp,
    metrics: {
      selected_entries: selected.length,
      selected_utf16_code_units: rendered.length,
      selected_unicode_code_points: Array.from(rendered).length,
      selected_utf8_bytes: renderedBytes,
      estimated_input_tokens: Math.ceil(renderedBytes / 4),
      estimated_token_method: "UTF-8 bytes divided by 4; estimate only",
      duplicate_entries: omitted.filter((item) => item.reason === "duplicate_content").length,
      deferred_entries: deferred.length,
      required_budget_overflow: requiredBudgetOverflow,
    },
  };
}
