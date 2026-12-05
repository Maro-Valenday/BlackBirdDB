/** Human-reviewed, root-scoped application of one prepared maintenance diff. */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export interface MaintenancePatchInput {
  root: string;
  relativePath: string;
  before: string;
  after: string;
  recommendationId: string;
  provenance?: string;
}

export interface MaintenancePatch {
  patch_id: string;
  recommendation_id: string;
  root: string;
  relative_path: string;
  before_sha256: string;
  after_sha256: string;
  before_bytes: number;
  after_bytes: number;
  confirmation_token: string;
  preview: true;
  provenance: string;
}

export interface MaintenanceApplyResult {
  status: "APPLIED" | "PREVIEW" | "REFUSED";
  patch_id: string;
  path: string;
  before_sha256: string;
  after_sha256: string | null;
  changed: boolean;
  verification: "HASH_MATCH" | "NOT_APPLIED" | "REFUSED";
  provenance: string;
}

export class MaintenanceApplyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "MaintenanceApplyError"; this.code = code; }
}

function sha(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }

function canonicalRoot(root: string): string {
  if (!isAbsolute(root)) throw new MaintenanceApplyError("ROOT_INVALID", "maintenance root must be absolute");
  const value = resolve(root);
  if (!existsSync(value) || !statSync(value).isDirectory()) throw new MaintenanceApplyError("ROOT_INVALID", "maintenance root must be an existing directory");
  try {
    return realpathSync.native(value);
  } catch {
    throw new MaintenanceApplyError("ROOT_INVALID", "maintenance root could not be canonicalized");
  }
}

function assertNoSymlinkAncestors(root: string, candidate: string): void {
  const rel = relative(root, candidate);
  const segments = rel.split(/[\\/]+/u).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = resolve(current, segment);
    if (!existsSync(current)) break;
    let stat;
    try { stat = lstatSync(current); }
    catch { throw new MaintenanceApplyError("PATH_LINK_INVALID", "maintenance could not inspect the target path"); }
    if (stat.isSymbolicLink()) throw new MaintenanceApplyError("PATH_LINK_INVALID", "maintenance refuses symbolic-link ancestors or targets");
  }
}

function targetPath(root: string, relativePath: string): string {
  if (relativePath.trim() === "" || isAbsolute(relativePath)) throw new MaintenanceApplyError("PATH_INVALID", "maintenance path must be a non-empty relative path");
  const candidate = resolve(root, relativePath);
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(".." + requireSeparator()) || isAbsolute(rel)) throw new MaintenanceApplyError("PATH_OUTSIDE_ROOT", "maintenance path escapes the allowed root");
  assertNoSymlinkAncestors(root, candidate);
  if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) throw new MaintenanceApplyError("PATH_LINK_INVALID", "maintenance refuses symbolic-link targets");
  return candidate;
}

function requireSeparator(): string { return process.platform === "win32" ? "\\" : "/"; }

export function prepareMaintenancePatch(input: MaintenancePatchInput): MaintenancePatch {
  const root = canonicalRoot(input.root);
  const target = targetPath(root, input.relativePath);
  if (typeof input.before !== "string" || typeof input.after !== "string") throw new MaintenanceApplyError("CONTENT_INVALID", "before and after must be strings");
  if (input.before === input.after) throw new MaintenanceApplyError("NO_CHANGE", "maintenance patch contains no change");
  if (input.recommendationId.trim() === "") throw new MaintenanceApplyError("RECOMMENDATION_REQUIRED", "recommendationId is required");
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== input.before) throw new MaintenanceApplyError("SOURCE_CHANGED", "target does not match the prepared before content");
  const patchId = `patch_${randomUUID()}`;
  const token = sha(`${patchId}:${sha(input.before)}:${sha(input.after)}`).slice(0, 24);
  return {
    patch_id: patchId, recommendation_id: input.recommendationId, root, relative_path: input.relativePath.replace(/\\/g, "/"),
    before_sha256: sha(input.before), after_sha256: sha(input.after), before_bytes: Buffer.byteLength(input.before), after_bytes: Buffer.byteLength(input.after),
    confirmation_token: token, preview: true, provenance: input.provenance ?? "bbdb.maintenance-apply",
  };
}

export function previewMaintenancePatch(patch: MaintenancePatch, before: string, after: string): string {
  if (sha(before) !== patch.before_sha256 || sha(after) !== patch.after_sha256) throw new MaintenanceApplyError("PATCH_HASH_INVALID", "preview content does not match the prepared hashes");
  return [
    `--- ${patch.relative_path}`,
    `+++ ${patch.relative_path}`,
    `@@ -1 +1 @@`,
    ...before.split(/\r?\n/u).map((line) => `-${line}`),
    ...after.split(/\r?\n/u).map((line) => `+${line}`),
  ].join("\n") + "\n";
}

export function applyMaintenancePatch(patch: MaintenancePatch, currentBefore: string, confirmationToken: string, after: string, options: { dryRun?: boolean } = {}): MaintenanceApplyResult {
  const target = targetPath(canonicalRoot(patch.root), patch.relative_path);
  const currentBytes = existsSync(target) ? readFileSync(target) : Buffer.from("");
  const current = currentBytes.toString("utf8");
  if (sha(current) !== patch.before_sha256 || current !== currentBefore) throw new MaintenanceApplyError("SOURCE_CHANGED", "target changed since the recommendation was prepared");
  if (sha(after) !== patch.after_sha256) throw new MaintenanceApplyError("PATCH_HASH_INVALID", "after content does not match the prepared patch");
  if (confirmationToken !== patch.confirmation_token) throw new MaintenanceApplyError("CONFIRMATION_REQUIRED", "the exact human confirmation token is required");
  if (options.dryRun === true) return { status: "PREVIEW", patch_id: patch.patch_id, path: target, before_sha256: patch.before_sha256, after_sha256: null, changed: false, verification: "NOT_APPLIED", provenance: patch.provenance };
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  // Re-check after directory creation in case a concurrently created ancestor
  // changed the path that the atomic rename will reach.
  targetPath(canonicalRoot(patch.root), patch.relative_path);
  const temp = `${target}.bbdb-apply-${randomUUID()}.tmp`;
  const mode = existsSync(target) ? statSync(target).mode : undefined;
  try {
    writeFileSync(temp, after, { encoding: "utf8", flag: "wx" });
    if (mode !== undefined) chmodSync(temp, mode);
    if (sha(readFileSync(temp)) !== patch.after_sha256) {
      throw new MaintenanceApplyError("APPLY_VERIFY_FAILED", "temporary maintenance file failed hash verification before replacement");
    }
    renameSync(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    if (error instanceof MaintenanceApplyError) throw error;
    throw new MaintenanceApplyError("APPLY_FAILED", error instanceof Error ? error.message : "maintenance patch could not be applied");
  }
  const verified = sha(readFileSync(target)) === patch.after_sha256;
  if (!verified) {
    throw new MaintenanceApplyError("APPLY_VERIFY_FAILED", "target content changed before final verification; refusing an unsafe rollback over unknown ownership");
  }
  return { status: "APPLIED", patch_id: patch.patch_id, path: target, before_sha256: patch.before_sha256, after_sha256: patch.after_sha256, changed: true, verification: "HASH_MATCH", provenance: patch.provenance };
}
