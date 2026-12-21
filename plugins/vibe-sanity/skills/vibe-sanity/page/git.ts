/** The few git facts a run records. Every call tolerates a folder that is not a repo. */
import { spawnSync } from "node:child_process";

function git(cwd: string, ...args: string[]): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

export interface GitState {
  root: string;
  branch: string;
  commit: string;
  /** Uncommitted changes, not counting the run folder (which ignores itself). */
  dirty: boolean;
}

export function gitState(cwd: string): GitState {
  const root = git(cwd, "rev-parse", "--show-toplevel");
  if (!root) throw new Error(`${cwd} is not inside a git repository`);
  const commit = git(root, "rev-parse", "HEAD");
  if (!commit) throw new Error(`${root} has no commits yet; commit the work first`);
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD") ?? "HEAD";
  const status = git(root, "status", "--porcelain", "--untracked-files=normal") ?? "";
  return { root, branch: branch === "HEAD" ? "detached" : branch, commit, dirty: status.length > 0 };
}

/** Like gitState, but for a folder that may sit outside a repo: commit "0000000" then. */
export function gitStateOrNone(cwd: string): GitState {
  try {
    return gitState(cwd);
  } catch {
    return { root: cwd, branch: "none", commit: "0000000", dirty: false };
  }
}
