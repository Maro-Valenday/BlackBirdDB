import test from "node:test";
import assert from "node:assert/strict";

import { selectProgressiveContext, type ContextSelectionEntry } from "../src/core/context-selection.ts";

const entries: ContextSelectionEntry[] = [
  { id: "task", source: "task", content: "task scope", required: true },
  { id: "invariant", source: "invariant", content: "keep production writes disabled", required: true },
  { id: "high", source: "memory", content: "high relevance evidence", relevance: 0.9 },
  { id: "duplicate", source: "memory", content: "high relevance evidence", relevance: 0.8 },
  { id: "low", source: "memory", content: "low relevance history", relevance: 0.1 },
  { id: "unicode", source: "memory", content: "unicode-data", relevance: 0.2 },
];

test("progressive selection preserves required entries and uses explicit units", () => {
  const result = selectProgressiveContext(entries, { maxChars: 64, maxBytes: 128, followUpBatchSize: 1 });
  assert.deepEqual(result.selected.slice(0, 2).map((entry) => entry.id), ["task", "invariant"]);
  assert.ok(result.selected.some((entry) => entry.id === "high"));
  assert.equal(result.metrics.estimated_token_method, "UTF-8 bytes divided by 4; estimate only");
  assert.ok(result.metrics.selected_utf8_bytes > 0);
  assert.ok(result.metrics.selected_unicode_code_points <= result.metrics.selected_utf16_code_units);
  assert.equal(result.metrics.duplicate_entries, 1);
});

test("optional context is deferred deterministically when the budget is exceeded", () => {
  const result = selectProgressiveContext(entries, { maxChars: 20, maxBytes: 64, followUpBatchSize: 2 });
  assert.ok(result.metrics.deferred_entries >= 1);
  assert.ok(result.follow_up.length >= 1);
  assert.deepEqual(result.follow_up[0].ids, result.omitted.filter((item) => item.reason !== "duplicate_content").slice(0, 2).map((item) => item.id));
  assert.equal(result.metrics.required_budget_overflow, true);
});

test("required entries are retained and overflow is explicit", () => {
  const result = selectProgressiveContext([{ id: "required", source: "invariant", content: "0123456789", required: true }], { maxChars: 2, maxBytes: 2 });
  assert.equal(result.selected.length, 1);
  assert.equal(result.metrics.required_budget_overflow, true);
  assert.equal(result.omitted.length, 0);
});
