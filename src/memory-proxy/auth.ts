import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const AUTH_FIELD = "OPENAI_API_KEY" as const;

export interface CodexAuthJsonCredentials {
  readonly apiKey: string;
  readonly sourcePath: string;
  readonly field: typeof AUTH_FIELD;
  readonly fingerprintPrefix: string;
  readonly loadedAt: string;
}

export interface CodexAuthJsonMetadata {
  readonly sourcePath: string;
  readonly field: typeof AUTH_FIELD;
  readonly fingerprintPrefix: string;
  readonly loadedAt: string;
}

export function codexAuthJsonPath(userProfile = homedir()): string {
  return resolve(userProfile, ".codex", "auth.json");
}

function fingerprintPrefix(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function fail(code: string): never {
  throw new Error(code);
}

/** Read the primary user's Codex credential once; the secret is returned only to the caller. */
export function loadCodexAuthJson(path = codexAuthJsonPath()): CodexAuthJsonCredentials {
  const sourcePath = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(sourcePath, "utf8");
  } catch {
    fail("CODEX_AUTH_JSON_UNREADABLE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("CODEX_AUTH_JSON_INVALID");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("CODEX_AUTH_JSON_SHAPE_INVALID");
  const value = (parsed as Record<string, unknown>)[AUTH_FIELD];
  if (typeof value !== "string") fail("CODEX_AUTH_JSON_OPENAI_API_KEY_INVALID");
  const apiKey = value.trim();
  if (!apiKey) fail("CODEX_AUTH_JSON_OPENAI_API_KEY_EMPTY");
  if (/[\r\n]/u.test(value)) fail("CODEX_AUTH_JSON_OPENAI_API_KEY_NEWLINE");
  return {
    apiKey,
    sourcePath,
    field: AUTH_FIELD,
    fingerprintPrefix: fingerprintPrefix(apiKey),
    loadedAt: new Date().toISOString(),
  };
}

export function authMetadata(credentials: CodexAuthJsonCredentials): CodexAuthJsonMetadata {
  return {
    sourcePath: credentials.sourcePath,
    field: credentials.field,
    fingerprintPrefix: credentials.fingerprintPrefix,
    loadedAt: credentials.loadedAt,
  };
}
