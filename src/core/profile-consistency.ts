import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const PROFILE_CONSISTENCY_STATUSES = ["PASS", "FAIL", "BLOCKED", "UNKNOWN", "NOT_APPLICABLE"] as const;
export type ProfileConsistencyStatus = (typeof PROFILE_CONSISTENCY_STATUSES)[number];

export interface ProfileConsistencyCheck {
  readonly id: string;
  readonly status: ProfileConsistencyStatus;
  readonly reason: string;
  readonly evidence: readonly string[];
}

export interface ProfileConsistencyReport {
  readonly status: ProfileConsistencyStatus;
  readonly root: string;
  readonly profiles: {
    readonly lite: { readonly entrypoint: string; readonly script: string; readonly uiImport: boolean; readonly httpListener: boolean };
    readonly ui: { readonly entrypoint: string; readonly script: string; readonly coreImport: boolean; readonly databaseImport: boolean };
  };
  readonly checks: readonly ProfileConsistencyCheck[];
  readonly conflicts: readonly string[];
  readonly warnings: readonly string[];
}

function readText(root: string, relative: string): string {
  try { return readFileSync(resolve(root, relative), "utf8"); } catch { return ""; }
}

function check(id: string, status: ProfileConsistencyStatus, reason: string, evidence: readonly string[] = []): ProfileConsistencyCheck {
  return { id, status, reason, evidence };
}

function packageScripts(root: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readText(root, "package.json")) as { scripts?: unknown };
    return parsed.scripts !== null && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)
      ? parsed.scripts as Record<string, unknown>
      : {};
  } catch { return {}; }
}

function exists(root: string, relative: string): boolean {
  return existsSync(resolve(root, relative));
}

function hasAny(source: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(source));
}

/**
 * Read-only audit of the two distribution profiles. This is intentionally a
 * source/configuration check: it cannot prove that a process is running or
 * that a model consumed context, so those facts stay UNKNOWN elsewhere.
 */
export function auditProfileConsistency(inputRoot: string = process.cwd()): ProfileConsistencyReport {
  const root = isAbsolute(inputRoot) ? inputRoot : resolve(inputRoot);
  const scripts = packageScripts(root);
  const liteSource = readText(root, "src/mcp/server.ts");
  const liteTools = readText(root, "src/mcp/tools.ts");
  const uiLauncher = readText(root, "scripts/bbdb-ui.ts");
  const uiSource = readText(root, "src/ui/server.ts");
  const hooks = ["src/codex/automatic-context-hook.ts", "src/codex/coordination-session-hook.ts"]
    .filter((path) => exists(root, path));
  const hookSources = hooks.map((path) => readText(root, path));

  const checks: ProfileConsistencyCheck[] = [];
  const conflicts: string[] = [];
  const warnings: string[] = [];

  const liteScript = typeof scripts.lite === "string" ? scripts.lite : "";
  const uiScript = typeof scripts.ui === "string" ? scripts.ui : "";
  checks.push(liteScript === "node src/mcp/server.ts"
    ? check("lite.entrypoint", "PASS", "Lite uses the headless MCP entrypoint", [liteScript])
    : check("lite.entrypoint", "FAIL", "package.json does not point Lite at src/mcp/server.ts", [liteScript]));
  checks.push(uiScript === "node scripts/bbdb-ui.ts"
    ? check("ui.entrypoint", "PASS", "UI uses the optional local launcher", [uiScript])
    : check("ui.entrypoint", "FAIL", "package.json does not point UI at scripts/bbdb-ui.ts", [uiScript]));

  const liteUiImport = hasAny(liteSource, [/from\s+["'][^"']*ui\//u, /createUiServer/u, /src\/ui/u]);
  // MCP exports a stdio `createServer` factory; only HTTP imports/listeners
  // count as a UI runtime boundary here.
  const liteHttpListener = hasAny(liteSource, [/from\s+["']node:http["']/u, /\.listen\s*\(/u, /http\.createServer\s*\(/u]);
  checks.push(!liteUiImport
    ? check("lite.no-ui-import", "PASS", "Lite source has no UI server import")
    : check("lite.no-ui-import", "FAIL", "Lite imports the UI layer"));
  checks.push(!liteHttpListener
    ? check("lite.no-http-listener", "PASS", "Lite source has no HTTP listener")
    : check("lite.no-http-listener", "FAIL", "Lite contains an HTTP listener boundary"));

  const coreFiles = ["src/core/store.ts", "src/core/retrieval.ts", "src/core/policy.ts", "src/core/runtime-trace.ts"];
  const missingCore = coreFiles.filter((path) => !exists(root, path));
  checks.push(missingCore.length === 0
    ? check("shared.core-files", "PASS", "The shared Core files exist once in the checkout", coreFiles)
    : check("shared.core-files", "FAIL", "Required shared Core files are missing", missingCore));

  const migrationSource = readText(root, "src/core/store.ts");
  const schemaVersion = Number(migrationSource.match(/export const SCHEMA_VERSION\s*=\s*(\d+)/u)?.[1]);
  const latestMigrationFile = Number.isInteger(schemaVersion) && schemaVersion > 0
    ? readText(root, `src/core/migrate-v${schemaVersion}.ts`)
    : "";
  const priorVersion = schemaVersion - 1;
  const priorMigrationFile = priorVersion > 0 ? readText(root, `src/core/migrate-v${priorVersion}.ts`) : "";
  const migrationRegistered = (version: number): boolean =>
    migrationSource.includes(`MIGRATION_V${version}`)
    && new RegExp(`\\bMIGRATION_V${version}\\s*,`, "u").test(migrationSource);
  const migrationOk = Number.isInteger(schemaVersion) && schemaVersion > 1
    && migrationRegistered(schemaVersion)
    && latestMigrationFile.includes(`MIGRATION_V${schemaVersion}`)
    && new RegExp(`version:\\s*${schemaVersion}\\b`, "u").test(latestMigrationFile)
    && migrationRegistered(priorVersion)
    && priorMigrationFile.includes(`MIGRATION_V${priorVersion}`)
    && new RegExp(`version:\\s*${priorVersion}\\b`, "u").test(priorMigrationFile);
  checks.push(migrationOk
    ? check("shared.migrations", "PASS", `Both profiles resolve the V${schemaVersion} migration registry with V${priorVersion} continuity`, ["src/core/store.ts", `src/core/migrate-v${priorVersion}.ts`, `src/core/migrate-v${schemaVersion}.ts`])
    : check("shared.migrations", "FAIL", "Current and preceding schema migration wiring is incomplete"));

  const uiCoreImport = /from\s+["']\.\.\/core\/(?:store|runtime-trace|component-registry)\.ts["']/u.test(uiSource);
  const uiDatabaseImport = /openStore\s*\(/u.test(uiSource) && /dbPath/u.test(uiLauncher);
  checks.push(uiCoreImport
    ? check("ui.shared-core", "PASS", "UI server calls shared Core services", ["src/ui/server.ts"])
    : check("ui.shared-core", "FAIL", "UI server has no shared Core imports"));
  checks.push(uiDatabaseImport
    ? check("ui.shared-storage", "PASS", "UI launcher/server use the configured Core database", ["scripts/bbdb-ui.ts", "src/ui/server.ts"])
    : check("ui.shared-storage", "FAIL", "UI database path is not wired through the Core store"));

  const retrievalPolicy = /retriev|policy|ranking/iu.test(liteTools) && exists(root, "src/core/retrieval.ts") && exists(root, "src/core/policy.ts");
  checks.push(retrievalPolicy
    ? check("lite.memory-services", "PASS", "Lite exposes Core retrieval/policy services through MCP tools", ["src/mcp/tools.ts"])
    : check("lite.memory-services", "UNKNOWN", "MCP source does not expose enough evidence for retrieval/policy equivalence"));

  const hookDb = hookSources.length > 0 && hookSources.every((source) => /dbPathFromEnv|BLACKBIRD_DB/u.test(source));
  checks.push(hooks.length === 0
    ? check("hooks.boundary", "NOT_APPLICABLE", "No Codex hook source is present in this checkout")
    : hookDb
      ? check("hooks.boundary", "PASS", "Codex hooks resolve the Core database through the shared path contract", hooks)
      : check("hooks.boundary", "UNKNOWN", "Codex hook sources exist but their DB path contract is not fully observable", hooks));

  const generatedOrFrontend = hasAny(readText(root, "package.json"), [/electron/iu, /tauri/iu, /react/iu, /vue/iu]);
  checks.push(!generatedOrFrontend
    ? check("lite.optional-frontend", "PASS", "No mandatory frontend runtime is declared in package.json")
    : check("lite.optional-frontend", "UNKNOWN", "A frontend/runtime dependency is declared; Lite loading requires runtime inspection"));

  const failed = checks.filter((item) => item.status === "FAIL");
  const blocked = checks.filter((item) => item.status === "BLOCKED");
  const status: ProfileConsistencyStatus = failed.length > 0 ? "FAIL" : blocked.length > 0 ? "BLOCKED" : checks.some((item) => item.status === "UNKNOWN") ? "UNKNOWN" : "PASS";
  if (checks.some((item) => item.status === "UNKNOWN")) warnings.push("Static profile consistency does not prove live process identity, hook trust, provider execution, or model-side context consumption.");
  return {
    status,
    root,
    profiles: {
      lite: { entrypoint: "src/mcp/server.ts", script: liteScript, uiImport: liteUiImport, httpListener: liteHttpListener },
      ui: { entrypoint: "scripts/bbdb-ui.ts", script: uiScript, coreImport: uiCoreImport, databaseImport: uiDatabaseImport },
    },
    checks,
    conflicts,
    warnings,
  };
}
