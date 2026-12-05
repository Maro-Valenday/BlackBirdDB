import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { BaeStore, BaeTool, BaeToolContext, BaeToolResult } from "./autonomous-engineer.ts";

const DEFAULT_MAX_CONTENT = 40_000;
const DEFAULT_MAX_OUTPUT = 8_000;
const DEFAULT_TIMEOUT = 30_000;

export interface V17CandidateToolOptions {
  candidatePath: string;
  checkPath: string;
  protectedPaths?: string[];
  maxContentChars?: number;
  maxOutputChars?: number;
  timeoutMs?: number;
}

export interface V17PathFingerprint {
  path: string;
  exists: boolean;
  sha256: string | null;
  bytes: number;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function bounded(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 14))}...[truncated]`;
}

function safeRelativePath(value: string, field: string): string {
  if (value.trim() === "" || isAbsolute(value) || value.includes("\\")) throw new Error(`${field} must be a normalized relative path`);
  const normalized = value.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new Error(`${field} escapes the lab`);
  return normalized;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertNoReparse(root: string, candidate: string): void {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  if (!inside(resolvedRoot, resolvedCandidate)) throw new Error("candidate path escapes the lab");
  let cursor = resolvedRoot;
  const segments = relative(resolvedRoot, resolvedCandidate).split(/[\\/]/u).filter(Boolean);
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) throw new Error("reparse points are not allowed in the experiment lab");
  }
}

function pathFor(root: string, value: string, field: string): string {
  const relativePath = safeRelativePath(value, field);
  const path = resolve(root, relativePath);
  assertNoReparse(root, path);
  return path;
}

function error(summary: string, errorCode: string): BaeToolResult {
  return { status: "ERROR", summary, errorCode, retryable: false };
}

function stateExperiment(context: BaeToolContext, experimentId: unknown): { ok: true; id: string } | { ok: false; result: BaeToolResult } {
  if (context.stateStore === undefined) return { ok: false, result: error("experiment state store is required", "BAE_EXPERIMENT_STATE_REQUIRED") };
  if (typeof experimentId !== "string" || experimentId.trim() === "") return { ok: false, result: error("experimentId is required", "BAE_EXPERIMENT_ID_INVALID") };
  const row = context.stateStore.db.prepare("SELECT status,project FROM bae_experiments WHERE experiment_id=?").get(experimentId) as { status?: unknown; project?: unknown } | undefined;
  if (row === undefined) return { ok: false, result: error("experiment was not found", "BAE_EXPERIMENT_NOT_FOUND") };
  if (String(row.project) !== context.task.project) return { ok: false, result: error("experiment belongs to another project", "BAE_PROJECT_SCOPE") };
  if (String(row.status) !== "RUNNING") return { ok: false, result: error("experiment must be RUNNING before candidate work", "BAE_EXPERIMENT_STATE_INVALID") };
  return { ok: true, id: experimentId };
}

function fingerprint(root: string, paths: string[]): V17PathFingerprint[] {
  return paths.map((relativePath) => {
    const path = pathFor(root, relativePath, "protectedPath");
    if (!existsSync(path)) return { path: relativePath, exists: false, sha256: null, bytes: 0 };
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("protected path must be a regular file");
    const content = readFileSync(path);
    return { path: relativePath, exists: true, sha256: sha256(content), bytes: content.byteLength };
  });
}

function sameFingerprint(before: V17PathFingerprint[], after: V17PathFingerprint[]): boolean {
  return before.length === after.length && before.every((entry, index) => JSON.stringify(entry) === JSON.stringify(after[index]));
}

export function inspectV17Paths(rootInput: string, paths: string[]): V17PathFingerprint[] {
  const root = resolve(rootInput);
  return fingerprint(root, paths.slice(0, 32));
}

export function createV17CandidateTools(options: V17CandidateToolOptions): BaeTool[] {
  const candidatePath = safeRelativePath(options.candidatePath, "candidatePath");
  const checkPath = safeRelativePath(options.checkPath, "checkPath");
  const protectedPaths = (options.protectedPaths ?? []).slice(0, 32).map((path) => safeRelativePath(path, "protectedPath"));
  if (candidatePath === checkPath) throw new Error("candidatePath and checkPath must be distinct");
  if (protectedPaths.includes(candidatePath)) throw new Error("candidatePath must not overlap protected evaluator paths");
  const maxContentChars = Math.max(1, Math.min(DEFAULT_MAX_CONTENT, Math.trunc(options.maxContentChars ?? DEFAULT_MAX_CONTENT)));
  const maxOutputChars = Math.max(256, Math.min(DEFAULT_MAX_OUTPUT, Math.trunc(options.maxOutputChars ?? DEFAULT_MAX_OUTPUT)));
  const timeoutMs = Math.max(100, Math.min(DEFAULT_TIMEOUT, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT)));

  const requireLab = (context: BaeToolContext): string | undefined => {
    if (context.labRoot === undefined) return undefined;
    return resolve(context.labRoot);
  };

  const writeTool: BaeTool = {
    id: "bae.experiment_candidate_write",
    name: "Write experiment candidate",
    description: `Write only ${candidatePath} in the isolated lab for a RUNNING canonical ExperimentEngine experiment. Never write evaluator fixtures or production files.`,
    inputSchema: { type: "object", required: ["experimentId", "content"], properties: { experimentId: { type: "string", maxLength: 120 }, content: { type: "string", maxLength: maxContentChars } }, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "ISOLATED_WRITE",
    permissions: ["bae.write.lab"],
    timeoutMs: 5_000,
    version: "1",
    async execute(args, context) {
      const state = stateExperiment(context, args.experimentId);
      if (!state.ok) return state.result;
      const lab = requireLab(context);
      if (lab === undefined) return error("isolated lab root is required", "BAE_LAB_REQUIRED");
      if (typeof args.content !== "string" || args.content.length > maxContentChars) return error("candidate content exceeds the bounded limit", "BAE_CANDIDATE_TOO_LARGE");
      const target = pathFor(lab, candidatePath, "candidatePath");
      mkdirSync(dirname(target), { recursive: true });
      assertNoReparse(lab, target);
      const temporary = join(dirname(target), `.bae-candidate-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
      try {
        writeFileSync(temporary, args.content, { encoding: "utf8", flag: "wx" });
        renameSync(temporary, target);
      } catch (cause) {
        try { unlinkSync(temporary); } catch { /* best effort */ }
        return error(cause instanceof Error ? cause.message : "candidate write failed", "BAE_CANDIDATE_WRITE_FAILED");
      }
      const contentHash = sha256(args.content);
      return { status: "SUCCESS", summary: `wrote candidate ${candidatePath}`, data: { experimentId: state.id, path: candidatePath, sha256: contentHash, bytes: Buffer.byteLength(args.content, "utf8") }, changedFiles: [candidatePath], verified: false };
    },
  };

  const readTool: BaeTool = {
    id: "bae.experiment_candidate_read",
    name: "Read experiment candidate",
    description: `Read only the fixed candidate artifact ${candidatePath} from the isolated lab for a RUNNING experiment.`,
    inputSchema: { type: "object", required: ["experimentId"], properties: { experimentId: { type: "string", maxLength: 120 }, maxChars: { type: "number", maxLength: 8 } }, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 5_000,
    version: "1",
    async execute(args, context) {
      const state = stateExperiment(context, args.experimentId);
      if (!state.ok) return state.result;
      const lab = requireLab(context);
      if (lab === undefined) return error("isolated lab root is required", "BAE_LAB_REQUIRED");
      const target = pathFor(lab, candidatePath, "candidatePath");
      if (!existsSync(target)) return error("candidate artifact does not exist", "BAE_CANDIDATE_MISSING");
      const content = readFileSync(target, "utf8");
      const maxChars = Math.max(100, Math.min(maxContentChars, Number(args.maxChars ?? 6_000)));
      return { status: "SUCCESS", summary: `read candidate ${candidatePath}`, data: { experimentId: state.id, path: candidatePath, content: content.slice(0, maxChars), truncated: content.length > maxChars, sha256: sha256(content), bytes: Buffer.byteLength(content, "utf8") }, verified: true, verificationKind: "file_read" };
    },
  };

  const checkTool: BaeTool = {
    id: "bae.experiment_candidate_check",
    name: "Check experiment candidate",
    description: `Run only the fixed host-owned check ${checkPath} against ${candidatePath}; no shell, command or path arguments are accepted. Protected evaluator files are fingerprinted before and after execution.`,
    inputSchema: { type: "object", required: ["experimentId"], properties: { experimentId: { type: "string", maxLength: 120 } }, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.test"],
    timeoutMs,
    version: "1",
    async execute(args, context) {
      const state = stateExperiment(context, args.experimentId);
      if (!state.ok) return state.result;
      const lab = requireLab(context);
      if (lab === undefined) return error("isolated lab root is required", "BAE_LAB_REQUIRED");
      const candidate = pathFor(lab, candidatePath, "candidatePath");
      const check = pathFor(lab, checkPath, "checkPath");
      if (!existsSync(candidate)) return error("candidate artifact does not exist", "BAE_CANDIDATE_MISSING");
      if (!existsSync(check)) return error("candidate check does not exist", "BAE_CANDIDATE_CHECK_MISSING");
      const before = fingerprint(lab, protectedPaths);
       const run = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${lab}`, check, candidate], { cwd: lab, encoding: "utf8", timeout: timeoutMs, windowsHide: true, shell: false });
      const after = fingerprint(lab, protectedPaths);
      const output = bounded(`${String(run.stdout ?? "")}\n${String(run.stderr ?? "")}`, maxOutputChars);
      if (!sameFingerprint(before, after)) return error("candidate check modified protected evaluator files", "BAE_EVALUATOR_MUTATION");
      if (run.error !== undefined) return error(`candidate check failed: ${run.error.message}`, "BAE_CANDIDATE_CHECK_FAILED");
      const passed = run.status === 0;
      return { status: passed ? "SUCCESS" : "ERROR", summary: passed ? "candidate check passed" : `candidate check exited with ${run.status ?? "unknown"}`, data: { experimentId: state.id, candidatePath, checkPath, exitCode: run.status, stdout: output, protectedBefore: before, protectedAfter: after }, verified: passed, verificationKind: "test_run", errorCode: passed ? undefined : "BAE_CANDIDATE_CHECK_FAILED", retryable: false };
    },
  };

  return [writeTool, readTool, checkTool];
}

