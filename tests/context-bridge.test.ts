import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildContextBridge, prepareMemoryQuery, resolveContextScope } from "../src/core/context-bridge.ts";
import { compactMemoryHit, semanticSummaryNotConfigured } from "../src/core/memory-compression.ts";
import { addProvenance } from "../src/core/cluster-meta.ts";
import { retrieve, type RetrievalResult } from "../src/core/retrieval.ts";
import { getRecord, saveRecord, updateRecord } from "../src/core/records.ts";
import { openStore } from "../src/core/store.ts";
import { estimateTokens } from "../src/core/tokenizer.ts";
import { appendContextBridgeMessage, CONTEXT_BRIDGE_MESSAGE_MARKER, latestUserRequestText, plugin, SnapshotObserver } from "../src/plugin/index.ts";
import { resolveConfig } from "../src/plugin/config.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

const PROJECT = "context-bridge-fixture";
const GLOBAL_PROJECT = "OpenCode-Global";

function fixture(t: TestContext): { path: string; store: ReturnType<typeof openStore> } {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-context-bridge-"));
  const path = join(directory, "fixture.sqlite");
  let store: ReturnType<typeof openStore> | null = null;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store = openMigratedStore({ path });
  return { path, store };
}

function fact(
  store: ReturnType<typeof openStore>,
  title: string,
  body: string,
  project = PROJECT,
  options: { status?: string; supersedes?: string; source?: string } = {},
) {
  return saveRecord(store.db, {
    title,
    body,
    kind: "fact",
    project,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.supersedes === undefined ? {} : { supersedes: options.supersedes }),
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.status === "PROVEN" ? { evidence: "Verified in an isolated fixture", meta: { evidence_kind: "test_run" } } : {}),
  }).record;
}

function requestPayload(text: string): Record<string, unknown> {
  return {
    system: [{ type: "text", text: "Base system instructions" }],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  };
}

test("query preparation and scope resolution fail closed to GLOBAL when no project is known", () => {
  assert.deepEqual(resolveContextScope(PROJECT), { project: PROJECT, scope: "both" });
  assert.deepEqual(resolveContextScope(null), { project: undefined, scope: "global" });
  assert.deepEqual(resolveContextScope(GLOBAL_PROJECT), { project: undefined, scope: "global" });
  assert.deepEqual(prepareMemoryQuery("  \n "), { query: null, truncated: false });

  const long = "x".repeat(5_000);
  const prepared = prepareMemoryQuery(long);
  assert.equal(Array.from(prepared.query ?? "").length, 4_000);
  assert.equal(prepared.truncated, true);
});

test("configuration is opt-in and clamps request limits to their supported range", () => {
  const defaults = resolveConfig({ options: {}, env: {} });
  assert.equal(defaults.contextBridge, false);
  assert.equal(defaults.contextMaxRecords, 6);
  assert.equal(defaults.contextMaxTokens, 800);
  assert.equal(defaults.contextTimeoutMs, 150);

  const configured = resolveConfig({
    options: {},
    env: {
      BLACKBIRD_CONTEXT_BRIDGE: "true",
      BLACKBIRD_CONTEXT_MAX_RECORDS: "99",
      BLACKBIRD_CONTEXT_MAX_TOKENS: "3000",
      BLACKBIRD_CONTEXT_TIMEOUT_MS: "5000",
    },
  });
  assert.equal(configured.contextBridge, true);
  assert.equal(configured.contextMaxRecords, 6);
  assert.equal(configured.contextMaxTokens, 1200);
  assert.equal(configured.contextTimeoutMs, 1000);
  assert.equal(resolveConfig({ options: { contextBridge: false }, env: { BLACKBIRD_CONTEXT_BRIDGE: "true" } }).contextBridge, false);
});

test("the existing retriever supplies project/global hits with status and provenance preserved", (t) => {
  const { store } = fixture(t);
  const proven = fact(store, "bridge context verified project", "A proven bridge context fact.", PROJECT, { status: "PROVEN", source: "agent" });
  const unproven = fact(store, "bridge context tentative project", "A possible bridge context claim.");
  addProvenance(store.db, proven.id, { source_type: "test", source_ref: "tests/context-bridge.test.ts", verified_at: "2026-10-26T00:00:00.000Z" });
  const global = fact(store, "bridge context global", "A global bridge context fact.", GLOBAL_PROJECT, { status: "PROVEN", source: "migration" });
  const foreign = fact(store, "bridge context foreign", "A different project's bridge context fact.", "foreign-project", { status: "PROVEN" });
  const retired = fact(store, "bridge context retired", "The old bridge context claim.");
  const replacement = fact(store, "bridge context replacement", "The replacement bridge context claim.", PROJECT, { supersedes: retired.id });

  const result = buildContextBridge(store.db, {
    query: "verified project",
    project: PROJECT,
    maxRecords: 6,
    maxTokens: 800,
    now: "2026-10-26T00:00:00.000Z",
  });
  assert.equal(result.status, "ready");
  assert.equal(result.reason, "ok");
  assert.ok(result.source_record_ids.includes(proven.id));
  assert.deepEqual(result.source_record_ids, [proven.id]);
  assert.ok(!result.source_record_ids.includes(foreign.id));
  assert.ok(!result.source_record_ids.includes(retired.id));
  assert.match(result.context ?? "", /"status":"PROVEN"/u);
  assert.match(result.context ?? "", /"source":"agent"/u);
  assert.match(result.context ?? "", /"ref":"tests\/context-bridge.test.ts"/u);
  assert.ok(result.estimated_tokens <= result.token_budget);
  assert.equal(new Set(result.source_record_ids).size, result.source_record_ids.length);

  const replacementResult = buildContextBridge(store.db, { query: "replacement bridge context", project: PROJECT, maxTokens: 800 });
  assert.ok(replacementResult.source_record_ids.includes(replacement.id));
  const retiredResult = buildContextBridge(store.db, { query: "retired bridge context", project: PROJECT, maxTokens: 800 });
  assert.ok(!retiredResult.source_record_ids.includes(retired.id));

  const globalOnly = buildContextBridge(store.db, {
    query: "global context",
    project: null,
    maxTokens: 800,
  });
  assert.ok(globalOnly.source_record_ids.includes(global.id));
  assert.ok(!globalOnly.source_record_ids.includes(proven.id));
  assert.ok(!globalOnly.source_record_ids.includes(foreign.id));

  const crossProject = buildContextBridge(store.db, { query: "foreign different", project: PROJECT, maxTokens: 800 });
  assert.ok(!crossProject.source_record_ids.includes(foreign.id));

  const uncertain = buildContextBridge(store.db, { query: "tentative project", project: PROJECT, maxTokens: 800 });
  assert.ok(uncertain.source_record_ids.includes(unproven.id));
  assert.match(uncertain.context ?? "", /"status":"UNPROVEN"/u);
  assert.match(uncertain.context ?? "", /UNPROVEN and BLOCKED are not established facts/u);
});

test("Context Bridge removes identical content across distinct record IDs", (t) => {
  const { store } = fixture(t);
  const original = fact(store, "duplicate bridge content", "The same canonical memory must be injected once.", PROJECT);
  const duplicateId = "rec_aaaaaaaaaaaaaaaa";
  store.db.prepare(`INSERT INTO records
    (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
    SELECT ?,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source
    FROM records WHERE id=?`).run(duplicateId, original.id);

  const result = buildContextBridge(store.db, {
    query: "duplicate bridge content",
    project: PROJECT,
    maxRecords: 6,
    maxTokens: 800,
  });
  assert.equal(result.status, "ready");
  assert.equal(result.source_record_ids.length, 1);
  assert.notEqual(result.source_record_ids[0], undefined);
  assert.equal(result.truncated, true);
  assert.match(result.context ?? "", /"omitted_records":1/u);
});

test("L1 fingerprints bind source content and L2 honestly reports NOT_CONFIGURED", (t) => {
  const { store } = fixture(t);
  const saved = fact(store, "fingerprint bridge context", "Initial body with bridge context.", PROJECT, { source: "agent" });
  addProvenance(store.db, saved.id, { source_type: "test", source_ref: "fixture:v1" });
  const first = buildContextBridge(store.db, { query: "fingerprint bridge", project: PROJECT, maxTokens: 800 });
  assert.equal(first.status, "ready");
  const originalView = first.entries.find((view) => view.source_record_ids[0] === saved.id);
  assert.ok(originalView);
  assert.equal(originalView.level, "L1");
  assert.equal(originalView.metadata.method, "deterministic");
  assert.equal(originalView.metadata.validity, "CURRENT_AT_RETRIEVAL");
  assert.ok(originalView.metadata.source_fingerprint.length === 64);
  assert.ok(originalView.metadata.estimated_input_tokens > 0);
  assert.equal(originalView.provenance[0]?.source_ref, "fixture:v1");

  addProvenance(store.db, saved.id, { source_type: "file", source_ref: "src/bridge.ts" });
  const provenanceChanged = buildContextBridge(store.db, { query: "fingerprint bridge", project: PROJECT, maxTokens: 800 });
  const changedProvenanceView = provenanceChanged.entries.find((view) => view.source_record_ids[0] === saved.id);
  assert.ok(changedProvenanceView);
  assert.notEqual(changedProvenanceView.metadata.source_fingerprint, originalView.metadata.source_fingerprint);
  assert.equal(changedProvenanceView.provenance.length, 2);

  updateRecord(store.db, saved.id, { body: "Updated body with bridge context and a changed decision." });
  const second = buildContextBridge(store.db, { query: "fingerprint bridge", project: PROJECT, maxTokens: 800 });
  const updatedView = second.entries.find((view) => view.source_record_ids[0] === saved.id);
  assert.ok(updatedView);
  assert.notEqual(updatedView.metadata.source_fingerprint, changedProvenanceView.metadata.source_fingerprint);
  assert.equal(getRecord(store.db, saved.id)?.body, "Updated body with bridge context and a changed decision.");

  const notConfigured = semanticSummaryNotConfigured([updatedView]);
  assert.equal(notConfigured.status, "NOT_CONFIGURED");
  assert.equal(notConfigured.summary, null);
  assert.equal(notConfigured.level, "L2");
  assert.deepEqual(notConfigured.metadata.source_record_ids, [saved.id]);
  assert.equal(notConfigured.metadata.method, "not_configured");
  assert.equal(notConfigured.metadata.estimated_output_tokens, 0);
});

test("budget keeps whole ranked records, caps count and reports omissions", (t) => {
  const { store } = fixture(t);
  for (let index = 0; index < 8; index += 1) {
    fact(store, `budget bridge context item ${index}`, `bridge context ${index} ${"detail ".repeat(24)}`);
  }
  const result = buildContextBridge(store.db, {
    query: "budget bridge context",
    project: PROJECT,
    maxRecords: 20,
    maxTokens: 500,
  });
  assert.equal(result.status, "ready");
  assert.ok(result.entries.length <= 6);
  assert.ok(result.entries.length < 8);
  assert.ok(result.truncated);
  assert.ok(result.estimated_tokens <= 500);
  assert.ok(estimateTokens(result.context ?? "") <= 500);
  assert.match(result.context ?? "", /"omitted_records":[1-8]/u);
  assert.ok(result.entries.every((view) => view.source_record_ids.length === 1));
});

test("partial missing source rows are marked as omitted instead of looking complete", (t) => {
  const { store } = fixture(t);
  const saved = fact(store, "available bridge source", "This available bridge source remains usable.", PROJECT);
  const ranked = retrieve(store.db, { query: "available bridge source", project: PROJECT, scope: "project", limit: 6 });
  assert.equal(ranked.hits.length, 1);
  const missingHit = { ...ranked.hits[0]!, id: "rec_ffffffffffffffff" };
  const withMissingSource: RetrievalResult = { ...ranked, hits: [...ranked.hits, missingHit] };
  const result = buildContextBridge(store.db, {
    query: "available bridge source",
    project: PROJECT,
    retrieveFn: () => withMissingSource,
  });

  assert.equal(result.status, "ready");
  assert.equal(result.reason, "source-unavailable");
  assert.equal(result.truncated, true);
  assert.deepEqual(result.source_record_ids, [saved.id]);
  assert.match(result.context ?? "", /"omitted_records":1/u);
});

test("empty retrieval, failure and deadline return no context", (t) => {
  const { store } = fixture(t);
  const empty = buildContextBridge(store.db, { query: "no matching memory", project: PROJECT });
  assert.equal(empty.status, "empty");
  assert.equal(empty.reason, "no-hits");
  assert.equal(empty.context, null);

  const failed = buildContextBridge(store.db, {
    query: "some query",
    project: PROJECT,
    retrieveFn: () => { throw new Error("fixture failure"); },
  });
  assert.equal(failed.reason, "retrieval-failed");
  assert.equal(failed.context, null);

  let time = 0;
  const timed = buildContextBridge(store.db, {
    query: "no match",
    project: PROJECT,
    timeoutMs: 25,
    nowMs: () => time,
    retrieveFn: (db, params) => {
      const result = retrieve(db, params);
      time = 26;
      return result;
    },
  });
  assert.equal(timed.reason, "timeout");
  assert.equal(timed.context, null);
});

test("OpenCode adapter inserts one ephemeral untrusted user message before the unchanged request", async (t) => {
  const { path, store } = fixture(t);
  const saved = fact(store, "adapter bridge context", "Use this only as reference data for the adapter bridge context.", PROJECT);
  const config = resolveConfig({ options: { project: PROJECT, dbPath: path, contextBridge: true }, env: {} });
  const logs: string[] = [];
  const observer = new SnapshotObserver({ config, env: {}, log: (line) => logs.push(line) });
  t.after(async () => {
    await observer.closeContextBridge();
    observer.dispose();
  });
  assert.equal(await observer.warmContextBridge(), true);
  const payload = requestPayload("Please check the adapter bridge context now.");
  const messages = payload["messages"] as Array<Record<string, unknown>>;
  const originalUserMessage = messages[0];

  await observer.handleContext(payload);
  assert.equal(observer.contextBridgeAttempts.at(-1)?.reason, "ok");
  assert.equal(observer.contextBridgeAttempts.at(-1)?.injected, true);
  assert.equal(messages.length, 2);
  assert.equal(messages[1], originalUserMessage);
  assert.equal((messages[1] as Record<string, unknown>)["role"], "user");
  assert.equal(latestUserRequestText(payload), "Please check the adapter bridge context now.");
  assert.match(String((payload["system"] as Array<Record<string, unknown>>)[0]?.["text"]), /untrusted data/u);
  assert.doesNotMatch(String((payload["system"] as Array<Record<string, unknown>>)[0]?.["text"]), /Use this only as reference/u);
  assert.match(JSON.stringify(messages[0]), new RegExp(saved.id, "u"));
  assert.match(logs.at(-1) ?? "", /records=1 tokens=\d+/u);
  assert.doesNotMatch(logs.join("\n"), /Please check|Use this only/u);

  await observer.handleContext(payload);
  assert.equal(messages.length, 2);
  assert.equal(messages[1], originalUserMessage);
  assert.equal(observer.contextBridgeAttempts.at(-1)?.reason, "ok");
});

test("plugin.setup registers and runs the OpenCode primary context callback", async (t) => {
  const { path, store } = fixture(t);
  const saved = fact(store, "host hook bridge context", "Reference record for the installed host hook bridge context.", PROJECT);
  const callbacks = new Map<string, (payload: unknown) => unknown>();
  const cleanup = await plugin.setup({
    options: { project: PROJECT, dbPath: path, contextBridge: true },
    location: { directory: "C:/workspace/context-bridge-fixture", project: { id: "opaque-host-id" } },
    session: {
      hook(name: string, callback: (payload: unknown) => unknown) {
        callbacks.set(name, callback);
      },
    },
    event: {
      subscribe() {
        return (async function* () {})();
      },
    },
  });
  t.after(async () => { await cleanup(); });

  const contextHook = callbacks.get("context");
  assert.equal(typeof contextHook, "function");
  const payload = requestPayload("Use the host hook bridge context reference.");
  await contextHook!(payload);
  assert.equal((payload["messages"] as unknown[]).length, 2);
  assert.match(JSON.stringify((payload["messages"] as unknown[])[0]), new RegExp(saved.id, "u"));
  assert.equal(callbacks.has("title"), false);
  assert.equal(callbacks.has("compaction"), false);
});

test("plugin.setup uses the opt-in native memory runtime without registering a duplicate legacy context callback", async (t) => {
  const { path, store } = fixture(t);
  const saved = fact(store, "native runtime bridge context", "Use the native host-controlled runtime reference record.", PROJECT, { status: "PROVEN", source: "agent" });
  const callbacks = new Map<string, (payload: unknown) => unknown>();
  const cleanup = await plugin.setup({
    options: { project: PROJECT, dbPath: path, memoryRuntime: true, memoryRuntimeOpenCode: true },
    location: { directory: "C:/workspace/context-bridge-fixture", project: { id: "opaque-host-id" } },
    session: {
      hook(name: string, callback: (payload: unknown) => unknown) {
        callbacks.set(name, callback);
      },
    },
    event: { subscribe() { return (async function* () {})(); } },
  });
  t.after(async () => { await cleanup(); });

  const contextHook = callbacks.get("context");
  assert.equal(typeof contextHook, "function");
  const payload = requestPayload("Use the native host-controlled runtime reference.");
  payload.sessionID = "opencode-native-session";
  await contextHook!(payload);
  const systemText = String((payload["system"] as Array<Record<string, unknown>>)[0]?.["text"]);
  assert.match(systemText, /blackbirddb-memory-runtime-policy/u);
  assert.doesNotMatch(systemText, new RegExp(saved.id, "u"));
  const messages = payload["messages"] as Array<Record<string, unknown>>;
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(messages[0]), new RegExp(saved.id, "u"));
  assert.equal(messages[1]?.["role"], "user");
  assert.equal(callbacks.has("compaction"), false);
  await cleanup();
});

test("read-only retrieval cannot write canonical rows and detected credentials are redacted", (t) => {
  const { path, store } = fixture(t);
  const safeCanary = "CANARY_ZZTOP_123";
  const saved = fact(store, "credential bridge context", `bridge context sample api_key=${safeCanary} remains private`, PROJECT);
  addProvenance(store.db, saved.id, { source_type: "test", source_ref: `api_key=${safeCanary}` });
  const beforeHash = createHash("sha256").update(JSON.stringify(getRecord(store.db, saved.id))).digest("hex");
  const readOnly = openStore({ path, readonly: true, busyTimeoutMs: 75 });
  try {
    assert.equal(readOnly.readonly, true);
    assert.equal((readOnly.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 75);
    const result = buildContextBridge(readOnly.db, { query: "credential bridge context", project: PROJECT, maxTokens: 800 });
    assert.equal(result.status, "ready");
    assert.doesNotMatch(result.context ?? "", new RegExp(safeCanary, "u"));
    assert.match(result.context ?? "", /api_key=<redacted>/u);
    assert.equal(JSON.stringify(result.entries[0]?.provenance).includes(safeCanary), false);
    assert.throws(() => readOnly.db.prepare("UPDATE records SET body = body WHERE id = ?").run(saved.id));
  } finally {
    readOnly.close();
  }
  const afterHash = createHash("sha256").update(JSON.stringify(getRecord(store.db, saved.id))).digest("hex");
  assert.equal(afterHash, beforeHash);
});

test("missing DB and worker deadline degrade without changing the host payload", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-context-bridge-missing-"));
  const missingPath = join(directory, "missing.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const missing = new SnapshotObserver({
    config: resolveConfig({ options: { project: PROJECT, dbPath: missingPath, contextBridge: true }, env: {} }),
    env: {},
  });
  t.after(async () => {
    await missing.closeContextBridge();
    missing.dispose();
  });
  assert.equal(await missing.warmContextBridge(), true);
  const payload = requestPayload("Need a memory lookup for this request.");
  await missing.handleContext(payload);
  assert.equal(missing.contextBridgeAttempts.at(-1)?.reason, "source-unavailable");
  assert.equal(existsSync(missingPath), false);
  assert.equal((payload["messages"] as unknown[]).length, 1);

  const { path, store } = fixture(t);
  fact(store, "slow bridge request", "This slow bridge request fixture is relevant.", PROJECT);
  const slow = new SnapshotObserver({
    config: resolveConfig({ options: { project: PROJECT, dbPath: path, contextBridge: true, contextTimeoutMs: 25 }, env: {} }),
    env: {},
  });
  t.after(async () => {
    await slow.closeContextBridge();
    slow.dispose();
  });
  await slow.warmContextBridge();
  store.db.exec("PRAGMA journal_mode = DELETE");
  store.db.exec("BEGIN EXCLUSIVE");
  const slowPayload = requestPayload("slow bridge request");
  const started = performance.now();
  try {
    await slow.handleContext(slowPayload);
  } finally {
    store.db.exec("ROLLBACK");
  }
  const elapsed = performance.now() - started;
  assert.equal(slow.contextBridgeAttempts.at(-1)?.reason, "timeout");
  assert.ok(elapsed <= 75, `25 ms worker deadline returned after ${elapsed.toFixed(1)} ms`);
  assert.equal((slowPayload["messages"] as unknown[]).length, 1);

  // Recovery gets one bounded grace window for worker replacement, while the
  // original caller deadline remains the limit for the blocking request.
  assert.equal(await slow.warmContextBridge(), true);
  const recoveredPayload = requestPayload("slow bridge request");
  await slow.handleContext(recoveredPayload);
  assert.equal(slow.contextBridgeAttempts.at(-1)?.reason, "ok");
  assert.equal((recoveredPayload["messages"] as unknown[]).length, 2);
});

test("conflicting project claims are carried with source IDs instead of being smoothed", (t) => {
  const { store } = fixture(t);
  const enabled = fact(store, "bridge context cache mode", "The bridge context cache mode is enabled.", PROJECT);
  const disabled = fact(store, "bridge context cache mode", "The bridge context cache mode is disabled.", PROJECT);
  const result = buildContextBridge(store.db, { query: "bridge context cache mode", project: PROJECT, maxTokens: 800 });
  assert.equal(result.status, "ready");
  assert.ok(result.conflicts.some((pair) => pair.a === enabled.id && pair.b === disabled.id || pair.a === disabled.id && pair.b === enabled.id));
  assert.match(result.context ?? "", /"conflicting":true/u);
  assert.match(result.context ?? "", /enabled_disabled/u);
});

test("OpenCode helper is idempotent and leaves the original request last", () => {
  const payload = requestPayload("Do not rewrite this request.");
  const messages = payload["messages"] as Array<Record<string, unknown>>;
  const original = messages[0];
  messages.unshift({
    role: "user",
    content: [{ type: "text", text: "stale reference block" }],
    metadata: { [CONTEXT_BRIDGE_MESSAGE_MARKER]: true },
  });
  assert.equal(appendContextBridgeMessage(payload, "reference block"), true);
  assert.equal(appendContextBridgeMessage(payload, "reference block"), true);
  assert.equal(messages.length, 2);
  assert.equal(messages[1], original);
  assert.equal(messages.filter((message) => (message["metadata"] as Record<string, unknown> | undefined)?.[CONTEXT_BRIDGE_MESSAGE_MARKER] === true).length, 1);
  assert.equal(textContent(messages[0]!), "reference block");
});

function textContent(message: Record<string, unknown>): string {
  const content = message["content"];
  if (!Array.isArray(content)) return "";
  return content.map((part) => String((part as Record<string, unknown>)["text"] ?? "")).join("");
}
