import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  analyzeCodebaseImpact,
  CODEBASE_MAP_ANALYZER_VERSION,
  codebaseMapCachePath,
  findCodebaseRelatedTests,
  findCodebaseSymbol,
  getCodebaseFile,
  getCodebaseMapStats,
  expandCodebaseMap,
  refreshCodebaseMap,
  resolveCodebaseMapRoot,
  searchCodebaseMap,
} from "../src/core/codebase-map.ts";
import { callTool, listTools } from "../src/mcp/tools.ts";
import type { ToolContext } from "../src/mcp/tools.ts";

interface Fixture { base: string; root: string; cache: string }

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "bbdb-codebase-map-test-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function write(root: string, path: string, contents: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, contents, "utf8");
}

function afterFixture(t: { after(fn: () => void): void }, item: Fixture): void {
  t.after(() => rmSync(item.base, { recursive: true, force: true }));
}

function projectSource(): string {
  return [
    "export interface ServiceOptions { mode: Mode }",
    "export type Mode = 'fast' | 'safe';",
    "export enum State { Ready }",
    "export class Service {",
    "  public run() { return 'PRIVATE_SENTINEL_SOURCE_BODY'; }",
    "}",
    "export function createService(options: ServiceOptions): Service { return new Service(); }",
    "const localHelper = () => true;",
    "",
  ].join("\n");
}

function statusOf(result: unknown): string {
  return String((result as Record<string, unknown>)["status"] ?? "");
}

test("initial indexing extracts JS and TS declarations, exports, imports, scripts and test links", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/service.ts", projectSource());
  write(f.root, "src/barrel.ts", "export { Service } from './service';\n");
  write(f.root, "tests/service.test.ts", "import { Service } from '../src/service.ts';\nnew Service();\n");
  write(f.root, "package.json", JSON.stringify({ scripts: { start: "node ./src/service.ts" }, main: "./src/service.ts" }));

  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache, now: new Date("2026-10-19T00:00:00.000Z") });
  assert.equal(refreshed.status, "PASS");
  assert.equal(refreshed.changes.added, 4);
  assert.equal(refreshed.symbols, 7);

  const service = findCodebaseSymbol(f.root, "Service", { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(service.results[0]?.["path"], "src/service.ts");
  assert.equal(service.results[0]?.["symbol_kind"], "class");
  assert.equal(service.results[0]?.["exported"], true);
  const run = findCodebaseSymbol(f.root, "run", { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(run.results[0]?.["symbol_kind"], "method");
  assert.equal(run.results.filter((item) => item["name"] === "run").length, 1);
  assert.equal(run.results[0]?.["parent_id"], "sym:src/service.ts#class:Service:0");
  const file = getCodebaseFile(f.root, "src/service.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> };
  const relations = file.file["relations"] as Record<string, unknown>;
  assert.ok((relations["dependents"] as Array<Record<string, unknown>>).some((item) => item["path"] === "tests/service.test.ts"));
  assert.ok((relations["dependents"] as Array<Record<string, unknown>>).some((item) => item["path"] === "src/barrel.ts"));
  assert.ok((relations["related_tests"] as Array<Record<string, unknown>>).some((item) => item["confidence"] === "static"));
  const tests = findCodebaseRelatedTests(f.root, { symbol: "Service" }, { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(tests.results[0]?.["path"], "tests/service.test.ts");
  const exactPath = searchCodebaseMap(f.root, "tests/service.test.ts", { cacheDir: f.cache, limit: 5 }) as { results: Array<Record<string, unknown>> };
  assert.equal(exactPath.results[0]?.["path"], "tests/service.test.ts");
  assert.ok(exactPath.results.every((item) => item["path"] === "tests/service.test.ts"));
  const entry = (getCodebaseFile(f.root, "package.json", { cacheDir: f.cache }) as { file: Record<string, unknown> }).file;
  assert.equal(entry["category"], "config");
  const serviceRelations = (getCodebaseFile(f.root, "src/service.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> }).file["relations"] as Record<string, unknown>;
  assert.ok((serviceRelations["entry_points"] as Array<Record<string, unknown>>).some((item) => String(item["script"]).includes("package_entry")));
  const barrelRelations = (getCodebaseFile(f.root, "src/barrel.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> }).file["relations"] as Record<string, unknown>;
  assert.ok((barrelRelations["imported_symbols"] as Array<Record<string, unknown>>).some((item) =>
    item["relation"] === "reexports_symbol" && item["local_name"] === "Service"
      && (item["target"] as Record<string, unknown>)["path"] === "src/service.ts"));
  const testRelations = (getCodebaseFile(f.root, "tests/service.test.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> }).file["relations"] as Record<string, unknown>;
  assert.ok((testRelations["imported_symbols"] as Array<Record<string, unknown>>).some((item) =>
    item["relation"] === "imports_symbol" && item["imported_name"] === "Service"
      && (item["target"] as Record<string, unknown>)["path"] === "src/service.ts"));
  assert.equal(statusOf(refreshed), "PASS");
});

test("symbol metadata and type relations stay path scoped", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/contracts.ts", [
    "export interface Contract { run(value: string): number; }",
    "export class Base { base(value: string): number { return value.length; } }",
    "export class Child extends Base implements Contract {",
    "  run(value: string): number { return this.base(value); }",
    "}",
  ].join("\n"));
  write(f.root, "src/other.ts", "export function run(value: string): number { return value.length; }\n");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const child = findCodebaseSymbol(f.root, "Child", { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(child.results.length, 1);
  assert.equal(child.results[0]?.["path"], "src/contracts.ts");
  assert.equal(child.results[0]?.["stable_id"], child.results[0]?.["id"]);
  assert.equal(child.results[0]?.["identity_scope"], "current_snapshot");
  assert.equal(child.results[0]?.["qualified_name"], "Child");
  assert.match(String(child.results[0]?.["signature"]), /^class Child extends Base implements Contract/u);
  assert.equal(String(child.results[0]?.["content_fingerprint"]).length, 64);
  assert.equal(child.results[0]?.["parser_version"], "token-grammar-v1");
  const childRelations = child.results[0]?.["relations"] as Array<Record<string, unknown>>;
  assert.deepEqual(childRelations.map((item) => [item["type"], item["target_name"]]), [
    ["extends", "Base"],
    ["implements", "Contract"],
  ]);
  assert.ok(childRelations.every((item) => item["evidence"] === "declaration_extends" || item["evidence"] === "declaration_implements"));

  const file = getCodebaseFile(f.root, "src/contracts.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> };
  const symbols = file.file["symbols"] as Array<Record<string, unknown>>;
  const fileChild = symbols.find((item) => item["name"] === "Child");
  assert.equal(fileChild?.["qualified_name"], "Child");
  assert.equal(fileChild?.["parser_version"], "token-grammar-v1");
  assert.equal(fileChild?.["identity_scope"], "current_snapshot");
  assert.equal(fileChild?.["id"], child.results[0]?.["id"]);
  assert.equal(JSON.stringify(file).includes("PRIVATE_SENTINEL_SOURCE_BODY"), false);

  const runs = findCodebaseSymbol(f.root, "run", { cacheDir: f.cache, limit: 20 }) as { results: Array<Record<string, unknown>> };
  assert.equal(runs.results.length, 3);
  assert.deepEqual(new Set(runs.results.map((item) => item["path"])), new Set(["src/contracts.ts", "src/other.ts"]));
  assert.equal(new Set(runs.results.map((item) => item["id"])).size, 3);
});

test("graph expansion seeds carry bounded symbol metadata and type relations", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/types.ts", [
    "export interface Contract { run(value: string): number; }",
    "export class Base { base(value: string): number { return value.length; } }",
    "export class Child extends Base implements Contract {",
    "  run(value: string): number { return this.base(value); }",
    "}",
  ].join("\n"));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const expansion = expandCodebaseMap(f.root, { cacheDir: f.cache, seed_symbols: [{ path: "src/types.ts", name: "Child" }], max_depth: 1, max_nodes: 4 });
  const seed = expansion.seeds[0] as Record<string, unknown>;
  assert.equal(seed["identity_scope"], "current_snapshot");
  assert.match(String(seed["signature"]), /^class Child extends Base implements Contract/u);
  assert.equal(seed["parser_version"], "token-grammar-v1");
  assert.equal(String(seed["content_fingerprint"]).length, 64);
  assert.deepEqual((seed["relations"] as Array<Record<string, unknown>>).map((item) => [item["type"], item["target_name"]]), [
    ["extends", "Base"], ["implements", "Contract"],
  ]);
  assert.equal(JSON.stringify(expansion).includes("source body"), false);
});

test("interface and object type method signatures retain parent, export and source span", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/contracts.ts", [
    "export interface Api {",
    "  dispatch(request: string): Promise<void>;",
    "  optional?(): boolean",
    "}",
    "export type Shape = {",
    "  configure<T>(value: T): T;",
    "  reset(): void",
    "};",
  ].join("\n"));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });

  const expected = [
    { name: "dispatch", parent: "sym:src/contracts.ts#interface:Api:0", line_start: 2, line_end: 2 },
    { name: "optional", parent: "sym:src/contracts.ts#interface:Api:0", line_start: 3, line_end: 3 },
    { name: "configure", parent: "sym:src/contracts.ts#type:Shape:0", line_start: 6, line_end: 6 },
    { name: "reset", parent: "sym:src/contracts.ts#type:Shape:0", line_start: 7, line_end: 7 },
  ];
  for (const item of expected) {
    const result = findCodebaseSymbol(f.root, item.name, { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
    const method = result.results.find((entry) => entry["name"] === item.name);
    assert.ok(method, `${item.name} should be indexed`);
    assert.equal(method["symbol_kind"], "method");
    assert.equal(method["parent_id"], item.parent);
    assert.equal(method["exported"], true);
    assert.equal(method["line_start"], item.line_start);
    assert.equal(method["line_end"], item.line_end);
  }
});

test("generic class methods retain parent, export and source span", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/repository.ts", [
    "export class Repository {",
    "  public find<T>(id: string): T { return id as unknown as T; }",
    "}",
  ].join("\n"));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });

  const result = findCodebaseSymbol(f.root, "find", { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  const method = result.results.find((entry) => entry["name"] === "find");
  assert.ok(method, "generic class method should be indexed");
  assert.equal(method["symbol_kind"], "method");
  assert.equal(method["parent_id"], "sym:src/repository.ts#class:Repository:0");
  assert.equal(method["exported"], true);
  assert.equal(method["line_start"], 2);
  assert.equal(method["line_end"], 2);
});

test("refresh reparses unchanged files when the analyzer version changes", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/repository.ts", [
    "export class Repository {",
    "  public find<T>(id: string): T { return id as unknown as T; }",
    "}",
  ].join("\n"));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });

  const cachePath = codebaseMapCachePath(f.root, f.cache);
  const db = new DatabaseSync(cachePath);
  try {
    db.prepare("DELETE FROM map_search WHERE path=? AND entity_type='symbol' AND label='find'").run("src/repository.ts");
    db.prepare("DELETE FROM map_symbols WHERE path=? AND name='find'").run("src/repository.ts");
    db.prepare("UPDATE map_meta SET value='1.1.0' WHERE key='analyzer_version'").run();
  } finally { db.close(); }

  const stale = findCodebaseSymbol(f.root, "find", { cacheDir: f.cache }) as { results: unknown[]; index: Record<string, unknown> };
  assert.equal(stale.results.length, 0);
  assert.equal(stale.index["freshness"], "analyzer_outdated");
  const staleStats = getCodebaseMapStats(f.root, { cacheDir: f.cache, verifyFreshness: true }) as {
    freshness_check: Record<string, unknown>;
  };
  assert.equal(staleStats.freshness_check["freshness"], "analyzer_outdated");
  assert.equal(staleStats.freshness_check["analyzer_version_current"], false);

  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.changes.updated, 1);
  assert.equal(refreshed.changes.unchanged, 0);
  assert.equal(refreshed.status, "PASS");
  const rebuilt = findCodebaseSymbol(f.root, "find", { cacheDir: f.cache }) as {
    results: Array<Record<string, unknown>>; index: Record<string, unknown>;
  };
  assert.equal(rebuilt.results[0]?.["parent_id"], "sym:src/repository.ts#class:Repository:0");
  assert.equal(rebuilt.index["analyzer_version"], CODEBASE_MAP_ANALYZER_VERSION);
  assert.equal(rebuilt.index["freshness"], "as_of_last_refresh");
});

test("filename-based test links are indexed by basename and capped with incomplete coverage", (t) => {
  const f = fixture();
  afterFixture(t, f);
  for (let index = 0; index < 101; index += 1) {
    write(f.root, `src/variant-${index}/shared.ts`, `export function source${index}() { return ${index}; }\n`);
    write(f.root, `tests/spec-${index}/shared.test.ts`, `export function test${index}() { return ${index}; }\n`);
  }

  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.edges, 10_000);
  assert.equal(refreshed.status, "INCONCLUSIVE");
  assert.equal(refreshed.complete, false);
  assert.equal(refreshed.skipped.relations_limited, true);
  assert.ok(refreshed.limitations.some((item) => item.includes("Filename-based test links were capped")));

  const stats = getCodebaseMapStats(f.root, { cacheDir: f.cache }) as {
    index: Record<string, unknown>; skipped_at_last_refresh: Record<string, unknown>;
  };
  assert.equal(stats.index["coverage"], "partial_or_unknown");
  assert.equal(stats.skipped_at_last_refresh["relations_limited"], true);
});

test("file details accept a limit and bound every returned collection", (t) => {
  const f = fixture();
  afterFixture(t, f);
  const imports: string[] = [];
  const declarations: string[] = [];
  const users: string[] = [];
  const tests: string[] = [];
  const scripts: Record<string, string> = {};
  for (let index = 0; index < 12; index += 1) {
    imports.push(`import { dep${index} } from "./deps/dep${index}";`);
    declarations.push(`export function local${index}() {}`);
    scripts[`start${index}`] = "node ./src/main.ts";
    write(f.root, `src/deps/dep${index}.ts`, `export const dep${index} = ${index};\n`);
    write(f.root, `src/users/user${index}.ts`, "import \"../main\";\n");
  }
  for (let index = 0; index < 4; index += 1) {
    tests.push(`import "../src/main";`);
    write(f.root, `tests/main.test${index}.ts`, tests[index]! + "\n");
  }
  write(f.root, "src/main.ts", [...imports, ...declarations].join("\n") + "\n");
  write(f.root, "package.json", JSON.stringify({ scripts }));

  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const result = getCodebaseFile(f.root, "src/main.ts", { cacheDir: f.cache, limit: 3 }) as {
    limits: { requested: number; truncated: boolean; collections: Record<string, { returned: number; truncated: boolean }> };
    file: { symbols: unknown[]; imports: unknown[]; relations: Record<string, unknown[]> };
  };
  assert.equal(result.limits.requested, 3);
  assert.equal(result.limits.truncated, true);
  assert.equal(result.file.symbols.length, 3);
  assert.equal(result.file.imports.length, 3);
  assert.equal(result.file.relations["imports_and_reexports"]!.length, 3);
  assert.equal(result.file.relations["dependents"]!.length, 3);
  assert.equal(result.file.relations["related_tests"]!.length, 3);
  assert.equal(result.file.relations["entry_points"]!.length, 3);
  assert.deepEqual(Object.values(result.limits.collections).map((item) => item.truncated), [true, true, true, true, true, true, true]);
});

test("named imports, aliases and re-exports link only to matching exported declarations", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/target.ts", [
    "export function published() {}",
    "export type Shape = { value: string };",
    "function privateHelper() {}",
    "",
  ].join("\n"));
  write(f.root, "src/consumer.ts", [
    "import { published as localPublished, type Shape as LocalShape, privateHelper } from './target';",
    "export { published as publicPublished } from './target';",
    "",
  ].join("\n"));
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const response = getCodebaseFile(f.root, "src/consumer.ts", { cacheDir: f.cache }) as { file: { relations: Record<string, unknown> } };
  const links = response.file.relations["imported_symbols"] as Array<Record<string, unknown>>;
  assert.deepEqual(links.map((item) => [item["relation"], item["local_name"], item["imported_name"], (item["target"] as Record<string, unknown>)["name"]]), [
    ["imports_symbol", "LocalShape", "Shape", "Shape"],
    ["imports_symbol", "localPublished", "published", "published"],
    ["reexports_symbol", "publicPublished", "published", "published"],
  ]);
  assert.equal(links.some((item) => item["local_name"] === "privateHelper"), false);
  assert.ok(links.every((item) => item["confidence"] === "static" && String(item["evidence"]).startsWith("static_named_binding:")));
});

test("named import binding resolution preserves JavaScript identifier case", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/target.ts", [
    "export function Foo() {}",
    "export function foo() {}",
    "",
  ].join("\n"));
  write(f.root, "src/consumer.ts", [
    "import { Foo as upper, foo as lower, FOO as wrongCase } from './target';",
    "",
  ].join("\n"));
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const response = getCodebaseFile(f.root, "src/consumer.ts", { cacheDir: f.cache }) as {
    file: { relations: Record<string, unknown> };
  };
  const links = response.file.relations["imported_symbols"] as Array<Record<string, unknown>>;
  assert.deepEqual(links.map((item) => [
    item["local_name"], item["imported_name"], (item["target"] as Record<string, unknown>)["name"],
  ]), [
    ["lower", "foo", "foo"],
    ["upper", "Foo", "Foo"],
  ]);
});

test("import binding and symbol edge identifiers survive line-only shifts", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/target.ts", "export function stableTarget() {}\n");
  write(f.root, "src/consumer.ts", "import { stableTarget as localTarget } from './target';\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const readIds = (): { bindingId: string; edgeId: string } => {
    const db = new DatabaseSync(codebaseMapCachePath(f.root, f.cache), { readOnly: true });
    try {
      return db.prepare(
        "SELECT b.id AS binding_id,e.id AS edge_id FROM map_import_bindings b JOIN map_edges e ON e.source_id=b.id",
      ).get() as { binding_id: string; edge_id: string };
    } finally { db.close(); }
  };
  const before = readIds();

  write(f.root, "src/consumer.ts", "\n\nimport { stableTarget as localTarget } from './target';\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const after = readIds();
  assert.deepEqual(after, before);
});

test("search favors exact declarations, returns bounded stable metadata, and omits source content", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/service.ts", projectSource());
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const first = searchCodebaseMap(f.root, "createService", { cacheDir: f.cache, limit: 3 }) as { results: Array<Record<string, unknown>> };
  const again = searchCodebaseMap(f.root, "createService", { cacheDir: f.cache, limit: 3 }) as { results: Array<Record<string, unknown>> };
  assert.equal(first.results[0]?.["name"], "createService");
  assert.deepEqual(first.results, again.results);
  assert.equal(first.results.length <= 3, true);
  assert.equal(JSON.stringify(first).includes("PRIVATE_SENTINEL_SOURCE_BODY"), false);
  const db = new DatabaseSync(codebaseMapCachePath(f.root, f.cache), { readOnly: true });
  try {
    const stored = db.prepare("SELECT group_concat(content, ' ') AS text FROM map_search").get() as { text: string };
    assert.equal(stored.text.includes("PRIVATE_SENTINEL_SOURCE_BODY"), false);
  } finally {
    db.close();
  }
});

test("descriptive search finds declarations from bounded redacted JSDoc terms", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/retry.ts", [
    "/** Retries delayed webhooks after transient provider failures. api_key: sk-proj-DOC-CANARY */",
    "export function executeQueue() { return 'PRIVATE_SENTINEL_SOURCE_BODY'; }",
  ].join("\n"));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });

  const query = "delayed webhooks transient provider failures";
  const result = searchCodebaseMap(f.root, query, { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(result.results[0]?.["path"], "src/retry.ts");
  assert.equal(result.results[0]?.["name"], "executeQueue");
  assert.equal(result.results[0]?.["match_basis"], "adjacent_jsdoc_terms");

  const response = JSON.stringify(result);
  assert.equal(response.includes("Retries delayed webhooks"), false);
  assert.equal(response.includes("PRIVATE_SENTINEL_SOURCE_BODY"), false);
  assert.equal(response.includes("sk-proj-DOC-CANARY"), false);

  const db = new DatabaseSync(codebaseMapCachePath(f.root, f.cache), { readOnly: true });
  try {
    const stored = db.prepare("SELECT content FROM map_search WHERE entity_type='symbol'").get() as { content: string };
    assert.ok(stored.content.includes("webhooks"));
    assert.equal(stored.content.includes("Retries delayed webhooks after transient provider failures"), false);
    assert.equal(stored.content.includes("PRIVATE_SENTINEL_SOURCE_BODY"), false);
    assert.equal(stored.content.includes("sk-proj-DOC-CANARY"), false);
  } finally {
    db.close();
  }
});

test("relative imports and reexports are refreshed when a dependency changes", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/a.ts", "export const alpha = 1;\n");
  write(f.root, "src/b.ts", "import { alpha } from './a';\nexport const beta = alpha;\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  let file = getCodebaseFile(f.root, "src/b.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> };
  let relations = file.file["relations"] as Record<string, unknown>;
  assert.ok((relations["imports_and_reexports"] as Array<Record<string, unknown>>).some((item) => item["path"] === "src/a.ts"));

  write(f.root, "src/c.ts", "export const gamma = 3;\n");
  write(f.root, "src/b.ts", "import { gamma } from './c';\nexport const beta = gamma;\n");
  const updated = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(updated.changes.added, 1);
  assert.equal(updated.changes.updated, 1);
  file = getCodebaseFile(f.root, "src/b.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> };
  relations = file.file["relations"] as Record<string, unknown>;
  assert.ok((relations["imports_and_reexports"] as Array<Record<string, unknown>>).some((item) => item["path"] === "src/c.ts"));
  assert.equal((relations["imports_and_reexports"] as Array<Record<string, unknown>>).some((item) => item["path"] === "src/a.ts"), false);
});

test("emitted JavaScript import extensions resolve to TypeScript sources", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/auth.ts", "export function verifyUserKey() { return true; }\n");
  write(f.root, "src/__tests__/auth-bearer.test.ts", [
    "import { verifyUserKey } from '../auth.js';",
    "verifyUserKey();",
    "",
  ].join("\n"));

  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const testFile = getCodebaseFile(f.root, "src/__tests__/auth-bearer.test.ts", { cacheDir: f.cache }) as {
    file: { relations: Record<string, unknown> };
  };
  const importedSymbols = testFile.file.relations["imported_symbols"] as Array<Record<string, unknown>>;
  assert.ok(importedSymbols.some((item) =>
    item["imported_name"] === "verifyUserKey"
      && (item["target"] as Record<string, unknown>)["path"] === "src/auth.ts"));

  const related = findCodebaseRelatedTests(f.root, { symbol: "verifyUserKey" }, { cacheDir: f.cache }) as {
    results: Array<Record<string, unknown>>;
  };
  assert.ok(related.results.some((item) => item["path"] === "src/__tests__/auth-bearer.test.ts"));
});

test("incremental refresh sees untracked files, additions, deletions and renames", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/old.ts", "export function oldName() { return 1; }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  write(f.root, "src/new.ts", "export function newName() { return 2; }\n");
  rmSync(join(f.root, "src", "old.ts"));
  const result = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.deepEqual(result.changes, { added: 1, updated: 0, deleted: 1, unchanged: 0 });
  assert.equal((findCodebaseSymbol(f.root, "oldName", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 0);
  assert.equal((findCodebaseSymbol(f.root, "newName", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 1);
});

test("freshness is explicit and does not parse or refresh during ordinary search", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/part.ts", "export function BeforeChange() {}\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  write(f.root, "src/part.ts", "export function AfterChange() {}\n");
  const before = searchCodebaseMap(f.root, "BeforeChange", { cacheDir: f.cache }) as { index: Record<string, unknown> };
  assert.equal(before.index["freshness"], "as_of_last_refresh");
  const stats = getCodebaseMapStats(f.root, { cacheDir: f.cache, verifyFreshness: true }) as { freshness_check: Record<string, unknown> };
  assert.equal(stats.freshness_check["freshness"], "changes_detected");
  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.changes.updated, 1);
  assert.equal((findCodebaseSymbol(f.root, "AfterChange", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 1);
});

test("separate roots have isolated cache files and results", (t) => {
  const a = fixture();
  const b = fixture();
  afterFixture(t, a);
  afterFixture(t, b);
  write(a.root, "src/shared.ts", "export function RootAlpha() {}\n");
  write(b.root, "src/shared.ts", "export function RootBeta() {}\n");
  refreshCodebaseMap(a.root, { cacheDir: a.cache });
  refreshCodebaseMap(b.root, { cacheDir: b.cache });
  assert.notEqual(codebaseMapCachePath(a.root, a.cache), codebaseMapCachePath(b.root, b.cache));
  assert.equal((findCodebaseSymbol(a.root, "RootBeta", { cacheDir: a.cache }) as { results: unknown[] }).results.length, 0);
  assert.equal((findCodebaseSymbol(b.root, "RootBeta", { cacheDir: b.cache }) as { results: unknown[] }).results.length, 1);
});

test("secrets, generated directories, binaries, symlink targets and unsupported extensions are excluded", (t) => {
  const f = fixture();
  afterFixture(t, f);
  const outside = join(f.base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "escaped.ts"), "export function EscapedSecret() {}\n", "utf8");
  write(f.root, ".env", "PRIVATE_ENV_SENTINEL=do-not-index\n");
  write(f.root, "src/visible.ts", "export function VisibleSource() {}\n");
  write(f.root, "node_modules/hidden.ts", "export function HiddenDependency() {}\n");
  write(f.root, "dist/generated.ts", "export function GeneratedOutput() {}\n");
  write(f.root, "notes.txt", "export function UnsupportedText() {}\n");
  writeFileSync(join(f.root, "src", "binary.ts"), Buffer.from([0, 1, 2]));
  let linked = false;
  try {
    symlinkSync(outside, join(f.root, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
    linked = true;
  } catch { /* the remaining assertions still cover path filtering */ }
  const result = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(result.status, "INCONCLUSIVE");
  const stats = getCodebaseMapStats(f.root, { cacheDir: f.cache }) as { totals: Record<string, unknown>; skipped_at_last_refresh: Record<string, unknown> };
  assert.equal((stats.totals["files"] as number) >= 1, true);
  assert.equal((stats.skipped_at_last_refresh["binary"] as number), 1);
  const indexedPaths = JSON.stringify(getCodebaseFile(f.root, "src/visible.ts", { cacheDir: f.cache }));
  assert.equal(indexedPaths.includes("PRIVATE_ENV_SENTINEL"), false);
  assert.equal((findCodebaseSymbol(f.root, "HiddenDependency", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 0);
  assert.equal((findCodebaseSymbol(f.root, "GeneratedOutput", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 0);
  assert.equal((findCodebaseSymbol(f.root, "UnsupportedText", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 0);
  if (linked) assert.equal((findCodebaseSymbol(f.root, "EscapedSecret", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 0);
});

test("empty projects and malformed configs are represented without inventing symbols", (t) => {
  const empty = fixture();
  const malformed = fixture();
  afterFixture(t, empty);
  afterFixture(t, malformed);
  assert.equal(refreshCodebaseMap(empty.root, { cacheDir: empty.cache }).status, "PASS");
  assert.equal((getCodebaseMapStats(empty.root, { cacheDir: empty.cache }) as { totals: Record<string, unknown> }).totals["files"], 0);
  write(malformed.root, "package.json", "{ invalid");
  const result = refreshCodebaseMap(malformed.root, { cacheDir: malformed.cache });
  assert.equal(result.status, "INCONCLUSIVE");
  assert.equal(result.skipped.parse_partial, 1);
});

test("an interrupted write transaction keeps the last committed map readable", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/value.ts", "export function CommittedVersion() {}\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const cachePath = codebaseMapCachePath(f.root, f.cache);
  const db = new DatabaseSync(cachePath);
  try {
    db.exec("CREATE TRIGGER fail_refresh BEFORE INSERT ON map_files BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END");
  } finally { db.close(); }
  write(f.root, "src/value.ts", "export function UncommittedVersion() {}\n");
  assert.throws(() => refreshCodebaseMap(f.root, { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_REFRESH_FAILED");
    return true;
  });
  const afterFailure = findCodebaseSymbol(f.root, "CommittedVersion", { cacheDir: f.cache }) as { results: unknown[] };
  assert.equal(afterFailure.results.length, 1);
  const cleanup = new DatabaseSync(cachePath);
  try { cleanup.exec("DROP TRIGGER fail_refresh"); } finally { cleanup.close(); }
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).changes.updated, 1);
  assert.equal((findCodebaseSymbol(f.root, "UncommittedVersion", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 1);
});

test("a missing cache index is reported without creating a database", (t) => {
  const f = fixture();
  afterFixture(t, f);
  const cachePath = codebaseMapCachePath(f.root, f.cache);
  assert.equal(existsSync(f.root), true);
  assert.equal(existsSync(cachePath), false);

  assert.throws(() => getCodebaseMapStats(f.root, { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_INDEX_MISSING");
    return true;
  });
  assert.equal(existsSync(cachePath), false);
  assert.equal(existsSync(f.cache), false);
});

test("schema 3 derived caches remain readable without metadata migration", (t) => {
  const f = fixture();
  afterFixture(t, f);
  mkdirSync(f.cache, { recursive: true });
  const canonical = realpathSync.native(f.root).replace(/\\/g, "/").toLowerCase();
  const rootKey = createHash("sha256").update(canonical).digest("hex");
  const cachePath = codebaseMapCachePath(f.root, f.cache);
  const db = new DatabaseSync(cachePath);
  try {
    db.exec([
      "CREATE TABLE map_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
      "CREATE TABLE map_files (path TEXT PRIMARY KEY, category TEXT NOT NULL, extension TEXT NOT NULL, byte_size INTEGER NOT NULL, mtime_ms REAL NOT NULL, content_hash TEXT NOT NULL, parse_status TEXT NOT NULL);",
      "CREATE TABLE map_symbols (id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, exported INTEGER NOT NULL, parent_id TEXT);",
      "CREATE TABLE map_imports (source_path TEXT NOT NULL, specifier TEXT NOT NULL, relation TEXT NOT NULL);",
      "CREATE TABLE map_import_bindings (id TEXT PRIMARY KEY, source_path TEXT NOT NULL, specifier TEXT NOT NULL, relation TEXT NOT NULL, imported_name TEXT NOT NULL, local_name TEXT NOT NULL, line INTEGER NOT NULL);",
      "CREATE TABLE map_scripts (package_path TEXT NOT NULL, name TEXT NOT NULL, target_specifier TEXT NOT NULL);",
      "CREATE TABLE map_edges (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, type TEXT NOT NULL, evidence TEXT NOT NULL, confidence TEXT NOT NULL);",
      "CREATE TABLE map_calls (id TEXT PRIMARY KEY, source_path TEXT NOT NULL, source_id TEXT NOT NULL, callee_name TEXT NOT NULL, qualifier TEXT, call_line INTEGER NOT NULL, language TEXT NOT NULL, target_id TEXT, resolution TEXT NOT NULL, evidence TEXT NOT NULL, confidence TEXT NOT NULL, analyzer_version TEXT NOT NULL);",
      "INSERT INTO map_meta(key,value) VALUES ('schema_version','3'),('analyzer_version','2.0.0'),('root_key','" + rootKey + "'),('last_refresh_at','2026-11-29T00:00:00.000Z'),('complete','true'),('skipped_too_large','0'),('skipped_binary','0'),('skipped_depth','0'),('parse_partial','0');",
      "INSERT INTO map_files(path,category,extension,byte_size,mtime_ms,content_hash,parse_status) VALUES ('src/legacy.ts','source','.ts',32,0,'legacy-hash','ok');",
      "INSERT INTO map_symbols(id,path,name,kind,line_start,line_end,exported,parent_id) VALUES ('sym:src/legacy.ts#function:legacy:0','src/legacy.ts','legacy','function',1,1,1,NULL);",
    ].join(""));
  } finally { db.close(); }

  const stats = getCodebaseMapStats(f.root, { cacheDir: f.cache, verifyFreshness: false }) as Record<string, unknown>;
  const index = stats["index"] as Record<string, unknown>;
  assert.equal(index["schema_version"], 3);
  assert.equal(index["analyzer_outdated"], true);
  assert.equal(index["freshness"], "analyzer_outdated");

  const found = findCodebaseSymbol(f.root, "legacy", { cacheDir: f.cache }) as { results: Array<Record<string, unknown>> };
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0]?.["signature"], null);
  assert.equal(found.results[0]?.["qualified_name"], null);
  assert.deepEqual(found.results[0]?.["relations"], []);

  const file = getCodebaseFile(f.root, "src/legacy.ts", { cacheDir: f.cache }) as { file: Record<string, unknown> };
  const symbol = (file.file["symbols"] as Array<Record<string, unknown>>)[0]!;
  assert.equal(symbol["parser_version"], null);
  assert.equal(symbol["content_fingerprint"], null);
  assert.equal(JSON.stringify(file).includes("source body"), false);
});

test("a damaged cache has an explicit rebuild path", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/item.ts", "export function RebuiltSymbol() {}\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const cachePath = codebaseMapCachePath(f.root, f.cache);
  writeFileSync(cachePath, "not a sqlite index", "utf8");
  assert.throws(() => getCodebaseMapStats(f.root, { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_INDEX_INVALID");
    return true;
  });
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache, rebuild: true }).status, "PASS");
  assert.equal((findCodebaseSymbol(f.root, "RebuiltSymbol", { cacheDir: f.cache }) as { results: unknown[] }).results.length, 1);
});

test("a dangling cache-index symlink into the project is rejected before SQLite can create its target", (t) => {
  const f = fixture();
  afterFixture(t, f);
  mkdirSync(f.cache, { recursive: true });
  const cachePath = codebaseMapCachePath(f.root, f.cache);
  const projectTarget = join(f.root, "derived-index.sqlite");
  try {
    symlinkSync(projectTarget, cachePath, "file");
  } catch (error) {
    t.skip(`file symlinks are unavailable in this environment: ${String(error)}`);
    return;
  }

  assert.equal(existsSync(projectTarget), false);
  assert.equal(lstatSync(cachePath).isSymbolicLink(), true);
  assert.throws(() => refreshCodebaseMap(f.root, { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_CACHE_LINK_INVALID");
    return true;
  });
  assert.equal(existsSync(projectTarget), false);
  assert.equal(lstatSync(cachePath).isSymbolicLink(), true);
});

test("a dangling cache-directory symlink into the project is rejected before mkdir", (t) => {
  const f = fixture();
  const cacheParent = join(f.base, "cache-parent");
  const cacheDir = join(cacheParent, "cache-link");
  const projectTarget = join(f.root, "derived-cache");
  mkdirSync(join(cacheParent, "placeholder"), { recursive: true });
  mkdirSync(projectTarget, { recursive: true });
  try {
    symlinkSync(projectTarget, cacheDir, "junction");
    rmSync(projectTarget, { recursive: true, force: true });
  } catch (error) {
    t.skip(`directory symlinks are unavailable in this environment: ${String(error)}`);
    return;
  }
  t.after(() => {
    try { unlinkSync(cacheDir); } catch { /* the fixture cleanup handles absent links */ }
    rmSync(f.base, { recursive: true, force: true });
  });

  assert.equal(existsSync(projectTarget), false);
  assert.equal(lstatSync(cacheDir).isSymbolicLink(), true);
  assert.throws(() => refreshCodebaseMap(f.root, { cacheDir }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_CACHE_LINK_INVALID");
    return true;
  });
  assert.equal(existsSync(projectTarget), false);
});

test("MCP requires an explicit absolute root, validates operation fields and does not open memory storage", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/entry.ts", "export function MappedOnly() {}\n");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  const previousRoot = process.env.BBDB_CODEBASE_ROOT;
  process.env.BBDB_CODEBASE_MAP_DIR = f.cache;
  delete process.env.BBDB_CODEBASE_ROOT;
  t.after(() => {
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
    if (previousRoot === undefined) delete process.env.BBDB_CODEBASE_ROOT;
    else process.env.BBDB_CODEBASE_ROOT = previousRoot;
  });
  let memoryOpened = false;
  const context: ToolContext = {
    db: () => { memoryOpened = true; throw new Error("memory store must not be opened"); },
    defaultProject: "codebase-map-tests",
    sessionId: null,
    log: () => {},
  };
  assert.ok(listTools().some((tool) => tool.name === "codebase_map"));
  const missingRoot = callTool("codebase_map", { operation: "stats" }, context);
  assert.equal(missingRoot.isError, true);
  assert.match(missingRoot.content[0]!.text, /^\[CODEBASE_ROOT_REQUIRED\]/);
  const relativeRoot = callTool("codebase_map", { operation: "refresh", root: "." }, context);
  assert.equal(relativeRoot.isError, true);
  assert.match(relativeRoot.content[0]!.text, /^\[CODEBASE_ROOT_INVALID\]/);
  const unused = callTool("codebase_map", { operation: "stats", root: f.root, query: "x" }, context);
  assert.equal(unused.isError, true);
  assert.match(unused.content[0]!.text, /^\[CODEBASE_ARGUMENT_NOT_APPLICABLE\]/);
  const refreshed = callTool("codebase_map", { operation: "refresh", root: f.root }, context);
  assert.equal(refreshed.isError, undefined);
  const found = callTool("codebase_map", { operation: "symbol", root: f.root, symbol: "MappedOnly" }, context);
  assert.equal(found.isError, undefined);
  const file = callTool("codebase_map", { operation: "file", root: f.root, path: "src/entry.ts", limit: 1 }, context);
  assert.equal(file.isError, undefined);
  assert.equal(memoryOpened, false);
  assert.equal(existsSync(join(f.root, "src", "entry.ts")), true);
  assert.equal(readFileSync(join(f.root, "src", "entry.ts"), "utf8").includes("MappedOnly"), true);
});

test("unsafe root escapes and invalid MCP result limits fail closed", (t) => {
  const f = fixture();
  afterFixture(t, f);
  assert.throws(() => codebaseMapCachePath(f.root, f.root), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_CACHE_IN_PROJECT");
    return true;
  });
  assert.throws(() => resolveCodebaseMapRoot(undefined, {}), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_ROOT_REQUIRED");
    return true;
  });
  write(f.root, "src/item.ts", "export function SafePath() {}\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.throws(() => getCodebaseFile(f.root, "../outside.ts", { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_PATH_INVALID");
    return true;
  });
  assert.throws(() => searchCodebaseMap(f.root, "SafePath", { cacheDir: f.cache, limit: 21 }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_LIMIT_INVALID");
    return true;
  });
});

test("call graph resolves local and aliased calls, preserves dynamic uncertainty, and computes incoming impact", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/a.ts", [
    "export function leaf() { return 1; }",
    "export function middle() { return leaf(); }",
    "export function recurse(n: number): number { return n > 0 ? recurse(n - 1) : 0; }",
  ].join("\n"));
  write(f.root, "src/other.ts", "export function leaf() { return 99; }\n");
  write(f.root, "src/b.ts", [
    "import { middle as renamed } from './a';",
    "export function top() { return renamed(); }",
  ].join("\n"));
  write(f.root, "src/ns.ts", "export function namespaceLeaf() { return 3; }\nfunction hiddenNamespace() { return 4; }\n");
  write(f.root, "src/ns-caller.ts", "import * as ns from './ns';\nexport function namespaceTop() { return ns.namespaceLeaf() + ns.hiddenNamespace(); }\n");
  write(f.root, "src/class-lib.ts", "export class A { work() { return 1; } }\n");
  write(f.root, "src/class-alias.ts", "import { A as Alias } from './class-lib';\nexport function aliasCaller() { return Alias.work(); }\n");
  write(f.root, "src/dynamic.ts", [
    "export function dynamicCaller(obj: { run(): void }) { return obj.run(); }",
  ].join("\n"));
  write(f.root, "tests/a.test.ts", "import { top } from '../src/b';\ntop();\n");

  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.status, "PASS");

  const db = new DatabaseSync(codebaseMapCachePath(f.root, f.cache));
  try {
    const calls = db.prepare("SELECT source_id,target_id,callee_name,resolution,confidence FROM map_calls ORDER BY callee_name,source_id").all() as Array<Record<string, unknown>>;
    const leafCall = calls.find((row) => row["callee_name"] === "leaf" && row["resolution"] === "confirmed");
    const aliasCall = calls.find((row) => row["callee_name"] === "renamed" && row["resolution"] === "confirmed");
    const namespaceCall = calls.find((row) => row["callee_name"] === "namespaceLeaf" && row["resolution"] === "confirmed");
    const hiddenNamespaceCall = calls.find((row) => row["callee_name"] === "hiddenNamespace");
    const classAliasCall = calls.find((row) => row["callee_name"] === "work" && row["source_id"]?.toString().includes("class-alias.ts"));
    const dynamicCall = calls.find((row) => row["callee_name"] === "run");
    assert.equal(leafCall?.["confidence"], "static");
    assert.equal(aliasCall?.["confidence"], "static");
    assert.equal(namespaceCall?.["confidence"], "static");
    assert.equal(hiddenNamespaceCall?.["resolution"], "candidate");
    assert.equal(hiddenNamespaceCall?.["target_id"], null);
    assert.equal(classAliasCall?.["resolution"], "candidate");
    assert.equal(classAliasCall?.["target_id"], null);
    assert.equal(dynamicCall?.["resolution"], "candidate");
    assert.equal(dynamicCall?.["target_id"], null);
    assert.ok(String(leafCall?.["target_id"]).startsWith("sym:src/a.ts#function:leaf:"));
  } finally { db.close(); }

  const impact = analyzeCodebaseImpact(f.root, { symbol: "leaf" }, { cacheDir: f.cache, max_depth: 3, max_results: 20, verify_freshness: true });
  assert.equal(impact.analyses.length, 2);
  const analysis = impact.analyses.find((item) => (item["target"] as Record<string, unknown>)?.["path"] === "src/a.ts")!;
  const direct = analysis["direct_callers"] as Array<Record<string, unknown>>;
  const transitive = analysis["transitive_callers"] as Array<Record<string, unknown>>;
  assert.ok(direct.some((row) => row["name"] === "middle"));
  assert.ok(transitive.some((row) => row["name"] === "top"));
  assert.ok((analysis["related_tests"] as Array<Record<string, unknown>>).some((row) => row["test_path"] === "tests/a.test.ts"));
  assert.equal(analysis["completeness"], "bounded_static");
  assert.ok(impact.limitations.some((item) => item.includes("runtime")));
  const importsOnly = analyzeCodebaseImpact(f.root, { symbol: "leaf" }, { cacheDir: f.cache, edge_types: ["imports"] });
  assert.equal((importsOnly.analyses[0]!["direct_callers"] as Array<unknown>).length, 0);
  assert.throws(() => analyzeCodebaseImpact(f.root, { symbol: "leaf" }, { cacheDir: f.cache, edge_types: ["unknown"] }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_IMPACT_EDGE_TYPES_INVALID");
    return true;
  });
  const truncated = analyzeCodebaseImpact(f.root, { path: "src/a.ts" }, { cacheDir: f.cache, max_results: 1 });
  assert.equal((truncated.target as Record<string, unknown>)["truncated"], true);
  assert.equal(truncated.analyses[0]!["completeness"], "inconclusive");
  assert.ok(truncated.warnings.some((item) => item.includes("limited")));

  write(f.root, "src/a.ts", [
    "export function leaf() { return 10; }",
    "export function middle() { return leaf(); }",
    "export function recurse(n: number): number { return n > 0 ? recurse(n - 1) : 0; }",
  ].join("\n"));
  const staleImpact = analyzeCodebaseImpact(f.root, { symbol: "leaf" }, { cacheDir: f.cache, verify_freshness: true });
  assert.equal(staleImpact.analyses.find((item) => (item["target"] as Record<string, unknown>)?.["path"] === "src/a.ts")?.["completeness"], "inconclusive");
  assert.ok(staleImpact.warnings.some((item) => item.includes("changes_detected")));
  refreshCodebaseMap(f.root, { cacheDir: f.cache });

  const recursion = analyzeCodebaseImpact(f.root, { symbol: "recurse" }, { cacheDir: f.cache, max_depth: 2, max_results: 5 });
  const recursionAnalysis = recursion.analyses[0]!;
  const recursionDirect = recursionAnalysis["direct_callers"] as Array<Record<string, unknown>>;
  assert.equal(recursionDirect.filter((row) => row["name"] === "recurse").length, 1);
  assert.ok(Number((recursionAnalysis["limits"] as Record<string, unknown>)["cycle_nodes_skipped"]) >= 0);
});

test("call graph refresh removes stale targets after a definition is replaced", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/flow.ts", "export function oldLeaf() { return 1; }\nexport function caller() { return oldLeaf(); }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal((analyzeCodebaseImpact(f.root, { symbol: "oldLeaf" }, { cacheDir: f.cache }).analyses[0]!["direct_callers"] as Array<unknown>).length, 1);
  write(f.root, "src/flow.ts", "export function newLeaf() { return 2; }\nexport function caller() { return newLeaf(); }\n");
  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.changes.updated, 1);
  assert.throws(() => analyzeCodebaseImpact(f.root, { symbol: "oldLeaf" }, { cacheDir: f.cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_SYMBOL_NOT_FOUND");
    return true;
  });
  const replacement = analyzeCodebaseImpact(f.root, { symbol: "newLeaf" }, { cacheDir: f.cache });
  assert.equal((replacement.analyses[0]!["direct_callers"] as Array<Record<string, unknown>>)[0]?.["name"], "caller");
});

test("MCP exposes bounded impact without opening the memory database", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/entry.ts", "export function leaf() {}\nexport function caller() { leaf(); }\n");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = f.cache;
  t.after(() => {
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  });
  let memoryOpened = false;
  const context: ToolContext = {
    db: () => { memoryOpened = true; throw new Error("memory store must not be opened"); },
    defaultProject: "codebase-impact-tests",
    sessionId: null,
    log: () => {},
  };
  const refreshed = callTool("codebase_map", { operation: "refresh", root: f.root }, context);
  assert.equal(refreshed.isError, undefined);
  const impact = callTool("codebase_map", {
    operation: "impact", root: f.root, symbol: "leaf", mode: "impact", max_depth: 2, max_results: 10, verify_freshness: true,
  }, context);
  assert.equal(impact.isError, undefined);
  const payload = impact.structuredContent as { operation: string; analyses: Array<Record<string, unknown>> };
  assert.equal(payload.operation, "impact");
  assert.equal((payload.analyses[0]!["direct_callers"] as Array<Record<string, unknown>>)[0]?.["name"], "caller");
  const invalid = callTool("codebase_map", { operation: "impact", root: f.root, path: "../outside.ts" }, context);
  assert.equal(invalid.isError, true);
  assert.equal(memoryOpened, false);
});

test("Python, Rust and Go adapters retain bounded heuristic call provenance", (t) => {
  const f = fixture();
  afterFixture(t, f);
  write(f.root, "src/pkg.py", "def leaf():\n    return 1\n");
  write(f.root, "src/main.py", "from .pkg import leaf as renamed\n\ndef top():\n    return renamed()\n\ndef uses_method(obj):\n    return obj.run()\n\nrenamed()\n");
  write(f.root, "src/lib.rs", "pub fn leaf() -> i32 { 1 }\npub fn caller() -> i32 { leaf() }\npub fn method_user(obj: Thing) { obj.run(); }\n");
  write(f.root, "src/main.go", "package main\n\nfunc leaf() int { return 1 }\nfunc caller() int { return leaf() }\nfunc methodUser(obj Worker) { obj.Run() }\n");
  const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(refreshed.status, "PASS");
  const db = new DatabaseSync(codebaseMapCachePath(f.root, f.cache));
  try {
    const rows = db.prepare("SELECT source_id,language,callee_name,resolution,confidence,target_id FROM map_calls WHERE callee_name IN ('renamed','leaf','run','Run') ORDER BY language,callee_name,call_line").all() as Array<Record<string, unknown>>;
    const python = rows.find((row) => row["language"] === "python" && row["callee_name"] === "renamed");
    const rust = rows.find((row) => row["language"] === "rust" && row["callee_name"] === "leaf");
    const go = rows.find((row) => row["language"] === "go" && row["callee_name"] === "leaf");
    const pythonMethod = rows.find((row) => row["language"] === "python" && row["callee_name"] === "run");
    const pythonTopLevel = rows.find((row) => row["language"] === "python" && row["callee_name"] === "renamed" && String(row["source_id"]).startsWith("file:"));
    const rustMethod = rows.find((row) => row["language"] === "rust" && row["callee_name"] === "run");
    const goMethod = rows.find((row) => row["language"] === "go" && row["callee_name"] === "Run");
    assert.equal(python?.["resolution"], "confirmed");
    assert.equal(python?.["confidence"], "heuristic");
    assert.equal(rust?.["resolution"], "confirmed");
    assert.equal(rust?.["confidence"], "heuristic");
    assert.equal(go?.["resolution"], "confirmed");
    assert.equal(go?.["confidence"], "heuristic");
    assert.ok(typeof python?.["target_id"] === "string");
    assert.equal(pythonMethod?.["resolution"], "candidate");
    assert.equal(pythonTopLevel?.["resolution"], "confirmed");
    assert.equal(rustMethod?.["resolution"], "candidate");
    assert.equal(goMethod?.["resolution"], "candidate");
    assert.equal(pythonMethod?.["target_id"], null);
  } finally { db.close(); }
});

