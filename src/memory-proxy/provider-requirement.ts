import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export type ProxyRequirementStatus = "NOT_REQUIRED" | "REQUIRED" | "UNKNOWN" | "CONFLICT";

export interface ProviderRequirementResult {
  readonly status: ProxyRequirementStatus;
  readonly provider: string | null;
  readonly baseUrl: string | null;
  readonly sourcePath: string | null;
  readonly reason: string;
  readonly diagnostics: readonly string[];
}

export interface ProviderRequirementInput {
  /** Optional inline config for isolated callers and tests. */
  readonly configText?: string;
  /** Path used for diagnostics when configText is supplied. */
  readonly configPath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  /** Optional project root whose .codex/config.toml may override the user layer. */
  readonly projectRoot?: string;
  readonly bbdbBaseUrl?: string;
}

interface ParsedConfig {
  readonly provider: string | null;
  readonly providerAssignments: number;
  readonly providerConflict: boolean;
  readonly bbdbBaseUrls: readonly string[];
  readonly malformed: readonly string[];
}

const DEFAULT_BBDB_BASE_URL = "http://127.0.0.1:8787/codex/default/v1";

function unquote(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) return null;
  if (quote === "'") return trimmed.slice(1, -1);
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function scalarValue(value: string): string | null {
  const comment = value.search(/\s+#/u);
  return unquote(comment >= 0 ? value.slice(0, comment).trim() : value.trim());
}

function safeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/$/u, "");
  } catch {
    return null;
  }
}

function parseConfig(text: string): ParsedConfig {
  let section = "";
  let provider: string | null = null;
  let providerAssignments = 0;
  let providerConflict = false;
  const bbdbBaseUrls: string[] = [];
  const malformed: string[] = [];
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/u);
    if (sectionMatch !== null) {
      section = sectionMatch[1].trim();
      continue;
    }
    const assignment = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u);
    if (assignment === null) {
      malformed.push(`line_${index + 1}`);
      continue;
    }
    const key = assignment[1];
    const relevant = section === "" && key === "model_provider"
      || section === "model_providers.bbdb" && key === "base_url";
    const value = scalarValue(assignment[2]);
    if (value === null) {
      if (relevant) malformed.push(`line_${index + 1}`);
      continue;
    }
    if (section === "" && key === "model_provider") {
      providerAssignments += 1;
      if (provider !== null && provider !== value) providerConflict = true;
      provider ??= value;
    }
    if (section === "model_providers.bbdb" && key === "base_url") bbdbBaseUrls.push(value);
  }
  return { provider, providerAssignments, providerConflict, bbdbBaseUrls, malformed };
}

function configPath(input: ProviderRequirementInput): string {
  const env = input.env ?? process.env;
  const codeHome = env.CODEX_HOME?.trim();
  if (codeHome) return resolve(codeHome, "config.toml");
  const userProfile = input.homeDirectory?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  return resolve(userProfile, ".codex", "config.toml");
}

function result(status: ProxyRequirementStatus, sourcePath: string | null, provider: string | null, baseUrl: string | null, reason: string, diagnostics: readonly string[] = []): ProviderRequirementResult {
  return { status, sourcePath, provider, baseUrl, reason, diagnostics };
}

export function detectProxyRequirement(input: ProviderRequirementInput = {}): ProviderRequirementResult {
  const userPath = input.configText === undefined ? configPath(input) : (input.configPath ? resolve(input.configPath) : "<inline>");
  const read = (path: string): { text: string | null; reason?: string } => {
    if (!existsSync(path)) return { text: null, reason: "CODEX_CONFIG_MISSING" };
    try { return { text: readFileSync(path, "utf8") }; } catch { return { text: null, reason: "CODEX_CONFIG_UNREADABLE" }; }
  };
  let userText: string | null | undefined = input.configText;
  let userReason: string | undefined;
  if (userText === undefined) ({ text: userText, reason: userReason } = read(userPath));
  if (userText === null) return result("UNKNOWN", userPath, null, null, userReason ?? "CODEX_CONFIG_MISSING");
  const userParsed = parseConfig(userText);
  if (userParsed.providerConflict || userParsed.providerAssignments > 1) return result("CONFLICT", userPath, userParsed.provider, null, "MODEL_PROVIDER_CONFLICT", userParsed.malformed);
  let sourcePath = userPath;
  let parsed = userParsed;
  const projectPath = input.projectRoot?.trim() === "" || input.projectRoot === undefined ? null : resolve(input.projectRoot, ".codex", "config.toml");
  if (projectPath !== null && projectPath !== userPath && existsSync(projectPath)) {
    let projectText: string;
    try { projectText = readFileSync(projectPath, "utf8"); } catch { return result("UNKNOWN", projectPath, null, null, "CODEX_PROJECT_CONFIG_UNREADABLE"); }
    const projectParsed = parseConfig(projectText);
    if (projectParsed.providerConflict || projectParsed.providerAssignments > 1) return result("CONFLICT", projectPath, projectParsed.provider, null, "PROJECT_MODEL_PROVIDER_CONFLICT", projectParsed.malformed);
    if (projectParsed.provider !== null) {
      sourcePath = projectPath;
      parsed = {
        provider: projectParsed.provider,
        providerAssignments: projectParsed.providerAssignments,
        providerConflict: projectParsed.providerConflict,
        bbdbBaseUrls: projectParsed.bbdbBaseUrls.length > 0 ? projectParsed.bbdbBaseUrls : userParsed.bbdbBaseUrls,
        malformed: [...userParsed.malformed, ...projectParsed.malformed],
      };
    }
  }
  if (parsed.provider === null) return result("UNKNOWN", sourcePath, null, null, "MODEL_PROVIDER_MISSING", parsed.malformed);
  if (parsed.provider.toLowerCase() !== "bbdb") return result("NOT_REQUIRED", sourcePath, parsed.provider, null, "ACTIVE_PROVIDER_IS_NOT_BBDB", parsed.malformed);
  const expected = safeUrl(input.bbdbBaseUrl ?? DEFAULT_BBDB_BASE_URL);
  const bases = parsed.bbdbBaseUrls.map(safeUrl);
  if (expected === null || bases.length === 0 || bases.some((value) => value === null)) return result("UNKNOWN", sourcePath, parsed.provider, null, "BBDB_PROVIDER_BASE_URL_MISSING_OR_INVALID", parsed.malformed);
  const distinct = [...new Set(bases)];
  if (distinct.length !== 1 || distinct[0] !== expected) return result("CONFLICT", sourcePath, parsed.provider, distinct[0] ?? null, "BBDB_PROVIDER_BASE_URL_CONFLICT", parsed.malformed);
  return result("REQUIRED", sourcePath, parsed.provider, distinct[0], "ACTIVE_PROVIDER_IS_BBDB", parsed.malformed);
}

export function codexConfigPath(input: Pick<ProviderRequirementInput, "env" | "platform" | "homeDirectory"> = {}): string {
  return configPath(input);
}

export const BBDB_DEFAULT_PROVIDER_BASE_URL = DEFAULT_BBDB_BASE_URL;
