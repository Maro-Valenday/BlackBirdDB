import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export interface GitRuntimeMetadata {
  gitRoot: string | null;
  gitBranch: string | null;
  gitWorktree: string | null;
}

const EMPTY: GitRuntimeMetadata = { gitRoot: null, gitBranch: null, gitWorktree: null };

/** Resolve repository and concrete worktree paths without guessing from the directory name. */
export function getGitRuntimeMetadata(workingDirectory: string): GitRuntimeMetadata {
  if (typeof workingDirectory !== "string" || workingDirectory.trim() === "" || workingDirectory.includes("\0")) {
    return { ...EMPTY };
  }
  try {
    const output = execFileSync("git", [
      "-C", resolve(workingDirectory), "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD", "--git-common-dir",
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_500,
      maxBuffer: 16_384,
      windowsHide: true,
    });
    const [worktreeValue, branchValue, commonDirectoryValue] = output.trim().split(/\r?\n/u);
    if (!worktreeValue || !branchValue || !commonDirectoryValue) return { ...EMPTY };
    const commonDirectory = resolve(workingDirectory, commonDirectoryValue);
    return {
      gitRoot: commonDirectory,
      gitBranch: branchValue,
      gitWorktree: resolve(workingDirectory, worktreeValue),
    };
  } catch {
    return { ...EMPTY };
  }
}
