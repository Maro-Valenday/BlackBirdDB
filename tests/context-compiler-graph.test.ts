import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { compileContext } from "../src/core/context-compiler.ts";
import {
  codebaseMapCachePath,
  expandCodebaseMap,
  getCodebaseMapStats,
  refreshCodebaseMap,
} from "../src/core/codebase-map.ts";
import { analyzePrompt, createPlan, openAiPanicStore, saveAnalysis } from "../src/core/ai-panic.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";

interface Fixture { base: string; root: string; cache: string; storePath: string }

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "bbdb-context-graph-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(root, { recursive: true });
  return { base, root, cache, storePath: join(base, "panic.sqlite") };
}

function write(root: string, path: string, contents: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

function graphProject(root: string): void {
  write(root, "src/entry.ts", "import { middle } from './middle.ts';\nexport function entry() { return middle(); }\n");
  write(root, "src/middle.ts", "import { core } from './core.ts';\nexport function middle() { return core(); }\n");
  write(root, "src/core.ts", "import { entry } from './entry.ts';\nexport function core() { return entry ? 'core' : 'core'; }\n");
  write(root, "src/isolated.ts", "export function isolated() { return 'unrelated'; }\n");
  write(root, "tests/entry.test.ts", "import { entry } from '../src/entry.ts';\ntest('entry', () => entry());\n");
  write(root, "tests/core.test.ts", "import { core } from '../src/core.ts';\ntest('core', () => core());\n");
}

function withMapCache<T>(cache: string, callback: () => T): T {
  const previous = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = cache;
  try { return callback(); }
  finally {
    if (previous === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previous;
  }
}

function compileFixture(fx: Fixture, maxBytes = 24_000, graphExpansion: Record<string, unknown> = {}): Record<string, unknown> {
  const store = openAiPanicStore({ path: fx.storePath, env: { BLACKBIRD_DB: join(fx.base, "primary.sqlite") }, cwd: fx.root });
  try {
    return compileContext(store.db, {
      project: "graph-fixture",
      plan_id: "plan-graph",
      task: { task_id: "task-graph", description: "Trace entry behavior", file_scope: ["src/entry.ts"], acceptance: ["acceptance-entry"], dependencies: [] },
      plan_revision: 1,
      analysis: {
        analysis_id: "analysis-graph",
        constraints: ["Use the selected project only."],
        verification_plan: ["run graph fixture tests"],
        context_sources: {
          engineering_invariants: { catalog_version: "v1", applicable: [] },
          codebase_map: {
            changed_file_candidates: [{ path: "src/entry.ts", type: "file" }],
            search: { results: [{ path: "src/entry.ts", type: "file" }, { path: "src/entry.ts", type: "symbol", name: "entry" }] },
            graph_expansion: graphExpansion,
          },
        },
      },
      root: fx.root,
      max_bytes: maxBytes,
    });
  } finally { store.close(); }
}

test("bounded graph expansion includes useful links, preserves direct context and excludes remote files", () => {
  const fx = fixture();
  try {
    graphProject(fx.root);
    const refreshed = refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true, now: new Date("2026-10-22T00:00:00.000Z") });
    assert.equal(refreshed.status, "PASS");
    const result = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], max_depth: 2, max_nodes: 12 });
    const paths = result.nodes.map((node) => String(node.path ?? ""));
    assert.ok(paths.includes("src/middle.ts"));
    assert.ok(paths.includes("tests/entry.test.ts"));
    assert.ok(paths.includes("src/core.ts"));
    assert.equal(paths.includes("src/isolated.ts"), false);
    assert.ok(result.nodes.every((node) => typeof (node.provenance as Record<string, unknown>)?.chain === "object"));
    assert.ok(result.nodes.some((node) => String((node.provenance as Record<string, unknown>)?.edge_type) === "test_for"));
    assert.equal(result.nodes.length <= 12, true);
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("graph traversal is deterministic, cycle-safe and respects depth and node limits", () => {
  const fx = fixture();
  try {
    graphProject(fx.root);
    refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true });
    const first = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], max_depth: 2, max_nodes: 2 });
    const second = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], max_depth: 2, max_nodes: 2 });
    assert.deepEqual(first.nodes, second.nodes);
    assert.ok(first.nodes.every((node) => Number(node.depth) <= 2));
    assert.ok(first.nodes.length <= 2);
    assert.equal(new Set(first.nodes.map((node) => String(node.node_id))).size, first.nodes.length);
    const shallow = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], max_depth: 1, max_nodes: 20 });
    assert.ok(shallow.nodes.every((node) => Number(node.depth) <= 1));
    assert.equal(shallow.nodes.some((node) => node.path === "tests/core.test.ts"), false);
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("unsupported edge types are ignored and different roots cannot mix", () => {
  const fx = fixture();
  const other = fixture();
  try {
    graphProject(fx.root);
    write(other.root, "src/other.ts", "export function other() {}\n");
    refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true });
    refreshCodebaseMap(other.root, { cacheDir: other.cache, rebuild: true });
    const index = codebaseMapCachePath(fx.root, fx.cache);
    const db = new DatabaseSync(index);
    try { db.prepare("INSERT INTO map_edges(id,source_id,target_id,type,evidence,confidence) VALUES(?,?,?,?,?,?)").run("unsupported-edge", "file:src/entry.ts", "file:src/isolated.ts", "runtime_call", "fixture", "static"); }
    finally { db.close(); }
    const result = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], edge_types: ["runtime_call", "imports"], max_depth: 1, max_nodes: 20 });
    assert.equal(result.nodes.some((node) => node.path === "src/isolated.ts"), false);
    assert.ok(result.warnings.some((warning) => warning.includes("runtime_call")));
    const isolated = expandCodebaseMap(other.root, { cacheDir: other.cache, seed_paths: ["src/entry.ts"], max_depth: 2, max_nodes: 20 });
    assert.equal(isolated.nodes.length, 0);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
    rmSync(other.base, { recursive: true, force: true });
  }
});

test("stale maps are labeled and context budget trims additions before direct files", () => {
  const fx = fixture();
  try {
    graphProject(fx.root);
    refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true });
    write(fx.root, "src/middle.ts", "import { core } from './core.ts';\nexport function middle() { return core() + 'changed'; }\n");
    const stats = withMapCache(fx.cache, () => getCodebaseMapStats(fx.root, { verifyFreshness: true }));
    assert.equal((stats.freshness_check as Record<string, unknown>).freshness, "changes_detected");
    const stale = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_paths: ["src/entry.ts"], freshness: "STALE", max_depth: 2, max_nodes: 12 });
    assert.equal(stale.freshness, "STALE");
    const compiled = withMapCache(fx.cache, () => compileFixture(fx, 1_000));
    assert.equal((compiled.graph_expansion as Record<string, unknown>).status, "STALE");
    assert.ok((compiled.relevant_files as Array<Record<string, unknown>>).some((row) => row.path === "src/entry.ts"));
    assert.ok((compiled.omitted_sources as Array<Record<string, unknown>>).some((row) => row.reason === "context_budget"));
    assert.ok(Number((compiled.token_budget_estimate as Record<string, unknown>).payload_bytes) >= 1_000);
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("direct symbol seeds reach the existing named binding edge without claiming a call graph", () => {
  const fx = fixture();
  try {
    graphProject(fx.root);
    refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true });
    const result = expandCodebaseMap(fx.root, { cacheDir: fx.cache, seed_symbols: [{ path: "src/core.ts", name: "core" }], max_depth: 2, max_nodes: 20 });
    assert.ok(result.nodes.some((node) => node.path === "src/middle.ts"));
    assert.ok(result.nodes.every((node) => !String(JSON.stringify(node)).includes("runtime call")));
    assert.ok(result.nodes.some((node) => String(JSON.stringify(node)).includes("named static symbol binding") || String(JSON.stringify(node)).includes("import binding bridge")));
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("AI Panic compile_context dispatcher returns the graph expansion package", () => {
  const fx = fixture();
  const store = openAiPanicStore({ path: fx.storePath, env: { BLACKBIRD_DB: join(fx.base, "primary.sqlite") }, cwd: fx.root });
  try {
    graphProject(fx.root);
    refreshCodebaseMap(fx.root, { cacheDir: fx.cache, rebuild: true });
    const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
    process.env.BBDB_CODEBASE_MAP_DIR = fx.cache;
    try {
      const analysis = analyzePrompt({
        prompt: "Trace the entry implementation and its tests.",
        project: "dispatcher-graph",
        context_sources: {
          codebase_map: {
            changed_file_candidates: [{ path: "src/entry.ts", type: "file" }],
            graph_expansion: { enabled: true, max_depth: 2, max_nodes: 6 },
          },
        },
      });
      saveAnalysis(store, analysis);
      const plan = createPlan(store, { analysis_id: analysis.analysis_id, project: "dispatcher-graph" });
      const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => Array.isArray(candidate.file_scope) && (candidate.file_scope as string[]).includes("src/**"));
      assert.ok(task);
      const context: ToolContext = { db: () => { throw new Error("primary DB must not be opened"); }, sessionId: null, defaultProject: "dispatcher-graph", aiPanicStore: store };
      const response = callTool("ai_panic", { operation: "compile_context", project: "dispatcher-graph", plan_id: plan.plan_id, task_id: task.task_id, root: fx.root, max_bytes: 24_000 }, context);
      assert.equal(response.isError, undefined);
      const payload = response.structuredContent as Record<string, unknown>;
      assert.equal((payload.graph_expansion as Record<string, unknown>).status, "APPLIED");
      assert.ok((payload.relevant_files as Array<Record<string, unknown>>).some((row) => row.path === "src/middle.ts"));
    } finally {
      if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
      else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
    }
  } finally {
    store.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});
