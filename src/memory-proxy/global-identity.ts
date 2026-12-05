import type { IncomingHttpHeaders } from "node:http";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { MemoryIdentity } from "../memory-brain/contracts.ts";

/**
 * Resolve a Codex request to a session that was registered by the trusted
 * SessionStart hook. The proxy never creates a binding from request metadata:
 * headers identify the lookup key only, while project/root come from the
 * coordination registry.
 */
export interface GlobalIdentityResolverOptions {
  readonly now?: () => number;
  readonly allowedStatuses?: readonly string[];
}

export type GlobalIdentityResolver = (
  spaceId: string,
  sessionId: string | null,
  headers: IncomingHttpHeaders,
  body: Record<string, unknown>,
) => MemoryIdentity | null;

function normalizeRoot(value: string): string | null {
  const candidate = value.trim();
  if (!candidate || candidate.includes("\0")) return null;
  const absolute = resolve(candidate);
  try {
    if (!statSync(absolute).isDirectory()) return null;
    const real = realpathSync.native(absolute);
    return process.platform === "win32" ? real.toLocaleLowerCase("en-US") : real;
  } catch {
    return null;
  }
}

function safeText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\0\r\n]/u.test(trimmed)) return null;
  return trimmed;
}

function routeMatches(spaceId: string, project: string, projectId: string): boolean {
  const route = safeText(spaceId, 200);
  if (route === null) return false;
  return route === "default" || route === project || route === projectId;
}

/**
 * Build a resolver over the existing coordination tables. This performs only
 * SELECTs and therefore does not register or mutate sessions itself.
 */
export function createGlobalIdentityResolver(
  db: DatabaseSync,
  options: GlobalIdentityResolverOptions = {},
): GlobalIdentityResolver {
  const now = options.now ?? (() => Date.now());
  const allowedStatuses = new Set(options.allowedStatuses ?? ["ACTIVE"]);
  return (spaceId, sessionId) => {
    const sid = safeText(sessionId, 240);
    if (sid === null) return null;
    let row: Record<string, unknown> | undefined;
    try {
      row = db.prepare(`
        SELECT s.session_id, s.project_id, s.canonical_project_root,
               s.status, s.expires_at, p.declared_project
          FROM coordination_sessions AS s
          JOIN coordination_projects AS p ON p.project_id = s.project_id
         WHERE s.session_id = ?
         LIMIT 1
      `).get(sid) as Record<string, unknown> | undefined;
    } catch {
      return null;
    }
    if (row === undefined) return null;
    const projectId = safeText(row.project_id, 200);
    const project = safeText(row.declared_project, 200);
    const storedRoot = safeText(row.canonical_project_root, 4_000);
    const status = safeText(row.status, 32);
    if (projectId === null || project === null || storedRoot === null || status === null || !allowedStatuses.has(status)) return null;
    const expiresAt = safeText(row.expires_at, 80);
    if (expiresAt === null) return null;
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now()) return null;
    const canonicalRoot = normalizeRoot(storedRoot);
    if (canonicalRoot === null || !existsSync(canonicalRoot) || !routeMatches(spaceId, project, projectId)) return null;
    return { project, root: canonicalRoot, session: sid };
  };
}
