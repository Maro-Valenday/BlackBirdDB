import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, resolve as resolvePath } from "node:path";

function canonicalPath(path: string): string {
  let cursor = resolvePath(path);
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  const canonical = realpathSync.native(cursor);
  return resolvePath(canonical, ...suffix).toLowerCase();
}

export function assertScenarioDbPathIsNotLive(dbPath: string, liveDbPath: string): void {
  const candidate = canonicalPath(dbPath);
  const live = canonicalPath(liveDbPath);
  if (candidate === live) {
    throw new Error(`BBDB-TEST-DB-001: refusing to use the live database path ${liveDbPath} as a scenario store`);
  }
}
