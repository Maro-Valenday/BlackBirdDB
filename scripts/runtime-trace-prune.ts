import { dbPathFromEnv, openStore } from "../src/core/store.ts";
import { pruneBaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { pruneRuntimeTrace, runtimeTraceMaxEvents, runtimeTraceRetentionDays } from "../src/core/runtime-trace.ts";
import { pruneMemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";
import { realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const requestedDbPath = arg("--db");
const dbPath = requestedDbPath ?? dbPathFromEnv();
if (!process.argv.includes("--confirm")) {
  throw new Error("runtime retention pruning is destructive; pass --confirm after reviewing --db and retention limits");
}
if (!process.argv.includes("--disposable")) {
  throw new Error("runtime retention pruning is disposable-only; pass --disposable with an isolated temporary database");
}
const repositoryDataPath = resolve(fileURLToPath(new URL("../data", import.meta.url)));
function canonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try { return resolve(realpathSync.native(current), ...suffix.reverse()); }
    catch {
      const parent = resolve(current, "..");
      if (parent === current) return resolve(path);
      suffix.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
}
function fileIdentity(path: string): string | null {
  try {
    const value = statSync(path);
    const dev = Number(value.dev), ino = Number(value.ino);
    return Number.isFinite(dev) && Number.isFinite(ino) && dev > 0 && ino > 0 ? `${dev}:${ino}` : null;
  } catch { return null; }
}
const normalizedDbPath = canonicalPath(dbPath).replace(/[\\/]+$/u, "").toLowerCase();
const normalizedRepositoryDataPath = canonicalPath(repositoryDataPath).replace(/[\\/]+$/u, "").toLowerCase();
const protectedPaths = [
  repositoryDataPath,
  process.env.BBDB_PRODUCTION_DB_PATH,
  process.env.BBDB_DIAGNOSTIC_PRODUCTION_DB,
  process.env.BLACKBIRD_DB,
].filter((value): value is string => typeof value === "string" && value.trim() !== "");
const targetIdentity = fileIdentity(dbPath);
if (normalizedDbPath === normalizedRepositoryDataPath || normalizedDbPath.startsWith(`${normalizedRepositoryDataPath}\\`)
  || protectedPaths.some((candidate) => {
    const canonicalCandidate = canonicalPath(candidate).replace(/[\\/]+$/u, "").toLowerCase();
    return normalizedDbPath === canonicalCandidate || (targetIdentity !== null && targetIdentity === fileIdentity(candidate));
  })) {
  throw new Error("refusing to prune the repository production database; pass an isolated disposable --db path");
}
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const disposableRoots = [
  tmpdir(),
  resolve(repositoryRoot, ".tmp"),
  process.env.BBDB_WORKSPACE_TMP_ROOT?.trim() || tmpdir(),
].map((root) => canonicalPath(root).replace(/[\\/]+$/u, "").toLowerCase());
if (!disposableRoots.some((root) => normalizedDbPath === root || normalizedDbPath.startsWith(`${root}\\`))) {
  throw new Error("retention pruning requires --db inside an isolated temporary root (OS temp, repository .tmp, or BBDB_WORKSPACE_TMP_ROOT)");
}
const retentionDays = Number(arg("--retention-days") ?? runtimeTraceRetentionDays());
const maxEvents = Number(arg("--max-events") ?? runtimeTraceMaxEvents());
const acquisitionRetentionDays = Number(arg("--acquisition-retention-days") ?? retentionDays);
const outboxRetentionDays = Number(arg("--outbox-retention-days") ?? retentionDays);
const outboxMaxRowsArg = arg("--outbox-max-rows");
const outboxMaxRows = outboxMaxRowsArg === undefined ? undefined : Number(outboxMaxRowsArg);
const quarantineRetentionArg = arg("--quarantine-retention-days");
const quarantineRetentionDays = quarantineRetentionArg === undefined ? undefined : Number(quarantineRetentionArg);
if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3_650) throw new Error("--retention-days must be an integer from 1 to 3650");
if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 1_000_000) throw new Error("--max-events must be an integer from 1 to 1000000");
if (!Number.isInteger(acquisitionRetentionDays) || acquisitionRetentionDays < 1 || acquisitionRetentionDays > 3_650) throw new Error("--acquisition-retention-days must be an integer from 1 to 3650");
if (!Number.isInteger(outboxRetentionDays) || outboxRetentionDays < 1 || outboxRetentionDays > 3_650) throw new Error("--outbox-retention-days must be an integer from 1 to 3650");
if (outboxMaxRows !== undefined && (!Number.isInteger(outboxMaxRows) || outboxMaxRows < 1 || outboxMaxRows > 1_000_000)) throw new Error("--outbox-max-rows must be an integer from 1 to 1000000");
if (quarantineRetentionDays !== undefined && (!Number.isInteger(quarantineRetentionDays) || quarantineRetentionDays < 1 || quarantineRetentionDays > 3_650)) throw new Error("--quarantine-retention-days must be an integer from 1 to 3650");

const store = openStore({ path: dbPath, busyTimeoutMs: 5_000 });
try {
  const result = pruneRuntimeTrace(store.db, { retentionDays, maxEvents });
  const acquisition = pruneMemoryAcquisitionLedger(store.db, { retentionDays: acquisitionRetentionDays });
  const outbox = pruneBaeMemoryOutbox(store.db, {
    retentionDays: outboxRetentionDays,
    ...(outboxMaxRows === undefined ? {} : { maxRows: outboxMaxRows }),
    ...(quarantineRetentionDays === undefined ? {} : { quarantineRetentionDays }),
  });
  process.stdout.write(`${JSON.stringify({ db: store.path, retention_days: retentionDays, max_events: maxEvents, acquisition_retention_days: acquisitionRetentionDays, outbox_retention_days: outboxRetentionDays, outbox_max_rows: outboxMaxRows ?? null, quarantine_retention_days: quarantineRetentionDays ?? null, acquisition, outbox, ...result })}\n`);
} finally {
  store.close();
}

