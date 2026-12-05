/**
 * Deterministic planning estimator shared by core and cluster code.
 *
 * This is not a provider tokenizer. It is the documented, dependency-free
 * estimate used for context budgeting and local diagnostics.
 */

import { charCount } from "./text.ts";

export const WORD_CHARS_PER_TOKEN = 4;
export const PUNCTUATION_CHARS_PER_TOKEN = 2;
export const WHITESPACE_TOKENS = 0;

export const TOKENIZER_METHOD =
  "ESTIMATOR, NOT A TOKENIZER. " +
  "METHOD: split the input into maximal runs of word characters ([\\p{L}\\p{N}_] - deliberately the same class core/text.ts tokenizeQuery uses) and runs of punctuation (every other non-whitespace character); whitespace runs cost 0 tokens; each run contributes max(1, ceil(runLength / charsPerToken)) with charsPerToken = 4 for word runs and 2 for punctuation runs. " +
  "The 4 is the widely quoted ~4-characters-per-token heuristic for English prose and was NOT calibrated against any tokenizer, because none is available in this project. " +
  "LIMIT 1: this is NOT a BPE, tiktoken or any other model tokenizer count and must never be reported as one. TASK.md §25 forbids adding a tokenizer dependency, so the error against a real tokenizer is UNMEASURED here and may be large in either direction. " +
  "LIMIT 2: punctuation is charged at 2 chars/token. Real vocabularies split many symbols individually (about 1 char/token) while also merging multi-symbol sequences, so on symbol-dense text (minified JSON, regexes, diffs) the error direction is genuinely unknown and unbounded by anything claimed here. " +
  "LIMIT 3: CJK text is UNDER-estimated: ideographs are word characters here and charged 4 per token, whereas real tokenizers split them per character or per pair. The fixtures pin a concrete example. " +
  "LIMIT 4: there is no per-language and no per-model calibration; English prose near 4 chars/token is the intended regime and nothing else is claimed. " +
  "LIMIT 5: the value is a PLANNING quantity for splitting a fixed allowance, not a billing or enforcement quantity; proportionality across candidates is what the budget actually needs. " +
  "GUARANTEES that ARE claimed and ARE tested: non-negative integer; never exceeds the input code-point count; never below ceil(nonWhitespaceChars/4); non-decreasing as characters are appended.";

function segments(text: string): Array<"word" | "punct" | number> {
  const out: Array<"word" | "punct" | number> = [];
  const re = /[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]+/gu;
  const isPunctuation = /[^\p{L}\p{N}_\s]/u;
  for (const match of text.matchAll(re)) {
    const raw = match[0];
    if (raw.length === 0) continue;
    out.push(isPunctuation.test(raw[0]!) ? "punct" : "word", raw.length);
  }
  return out;
}

export function contentCharCount(text: string): number {
  if (typeof text !== "string" || text === "") return 0;
  let count = 0;
  for (const ch of text) if (!/\s/u.test(ch)) count += 1;
  return count;
}

export function estimateTokens(text: unknown): number {
  if (typeof text !== "string" || text === "") return 0;
  let total = 0;
  const values = segments(text);
  for (let i = 0; i < values.length; i += 2) {
    const kind = values[i];
    const length = values[i + 1] as number;
    if (length <= 0) continue;
    const perToken = kind === "punct" ? PUNCTUATION_CHARS_PER_TOKEN : WORD_CHARS_PER_TOKEN;
    total += Math.max(1, Math.ceil(length / perToken));
  }
  return Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
}

export function estimatorLowerBound(text: unknown): number {
  if (typeof text !== "string" || text === "") return 0;
  return Math.ceil(contentCharCount(text) / WORD_CHARS_PER_TOKEN);
}

export function estimatorUpperBound(text: unknown): number {
  if (typeof text !== "string") return 0;
  return charCount(text);
}
