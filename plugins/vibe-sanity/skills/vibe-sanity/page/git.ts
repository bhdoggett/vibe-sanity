/** The few git facts a run records. Every call tolerates a folder that is not a repo. */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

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

/** `file`'s path inside the repo at `root`, or null when it is outside it. */
function repoRelative(root: string, file: string): string | null {
  let full = resolve(file);
  try {
    full = realpathSync(full);
  } catch {
    // Deleted: its path as recorded.
  }
  const rel = relative(root, full);
  return rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : rel;
}

/** Whether the tree has uncommitted changes other than to `file`. An error counts as changed. */
export function dirtyBeside(root: string, file: string): boolean {
  const rel = repoRelative(root, file);
  // Every untracked file listed: a folder holding only `file` must not count.
  const except = rel === null ? [] : ["--", ".", `:(exclude,literal)${rel}`];
  const out = git(root, "status", "--porcelain", "--untracked-files=all", ...except);
  return out === null || out.length > 0;
}

/**
 * Whether `from` is `head`, or sits behind it with nothing but `file` changed
 * between them (committing the master file after a promotion). False on any doubt.
 */
export function sameBeside(root: string, from: string, head: string, file: string): boolean {
  if (from === head) return true;
  if (!isAncestor(root, from, head)) return false;
  const changed = gitLines(root, "diff", "--name-only", "--no-renames", from, head);
  if (changed === null) return false;
  const rel = repoRelative(root, file);
  return changed.every((f) => f === rel);
}

/** Like gitState, but for a folder that may sit outside a repo: commit "0000000" then. */
export function gitStateOrNone(cwd: string): GitState {
  try {
    return gitState(cwd);
  } catch {
    return { root: cwd, branch: "none", commit: "0000000", dirty: false };
  }
}

function gitLines(cwd: string, ...args: string[]): string[] | null {
  const out = git(cwd, ...args);
  return out === null ? null : out.split("\n").filter((l) => l.length > 0);
}

/** The repo's identity: its first root commit (sorted), the same in every worktree and clone. */
export function repoId(root: string): string {
  const roots = gitLines(root, "rev-list", "--max-parents=0", "HEAD");
  if (!roots || roots.length === 0) throw new Error(`${root} has no commits yet; commit the work first`);
  return [...roots].sort()[0];
}

/** Full sha of a ref, or null when it does not name a commit. */
export function resolveRef(root: string, ref: string): string | null {
  return git(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`) || null;
}

/** True when `a` is `b` or sits behind it in history. */
export function isAncestor(root: string, a: string, b: string): boolean {
  return spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).status === 0;
}

export function commitExists(root: string, sha: string): boolean {
  return spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root }).status === 0;
}

/** Full shas reachable from `to` but not from `from`. */
export function commitsInRange(root: string, from: string, to: string): string[] {
  return gitLines(root, "rev-list", `${from}..${to}`) ?? [];
}

/**
 * Options that make every merge driver report a conflict. A driver such as
 * `merge=ours` drops one side without a word, so work that is missing would
 * look merged. `union` is built in; the others come from the git config.
 */
function noMergeDrivers(root: string): string[] {
  const keys = (gitLines(root, "config", "--name-only", "--get-regexp", "^merge\\..*\\.driver$") ?? []).concat("merge.union.driver");
  return [...new Set(keys)].flatMap((key) => ["-c", `${key}=false`]);
}

/**
 * Whether the work on a branch up to `tip` is in `target`, whatever commits
 * brought it there (a squash, a rebase): merging the branch would change
 * nothing. False when that can't be shown: later edits to the same lines make
 * the merge a conflict, which looks the same as work that was taken out again.
 * False too with a git without `merge-tree --write-tree` (before 2.38).
 */
export function workIsIn(root: string, tip: string, target: string): boolean {
  const base = git(root, "merge-base", tip, target);
  const tree = (commit: string) => git(root, "rev-parse", `${commit}^{tree}`);
  // A branch that changes nothing says nothing about whether it shipped.
  if (!base || tree(base) === tree(tip)) return false;
  const merged = git(root, ...noMergeDrivers(root), "merge-tree", "--write-tree", "--no-messages", target, tip);
  return merged !== null && merged === tree(target);
}

/** The tips of the local and remote branches named `branch`. */
export function branchTips(root: string, branch: string): string[] {
  const refs = gitLines(root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes") ?? [];
  return refs.flatMap((line) => {
    const sha = line.slice(0, line.indexOf(" "));
    const name = line.slice(sha.length + 1).replace(/^refs\/(heads|remotes\/[^/]+)\//, "");
    return name === branch ? [sha] : [];
  });
}

/** The tips of all local and remote branches, and HEAD, that have `sha` in their history. */
export function tipsWith(root: string, sha: string): string[] {
  const tips = gitLines(root, "for-each-ref", "--format=%(objectname)", "--contains", sha, "refs/heads", "refs/remotes") ?? [];
  const head = resolveRef(root, "HEAD");
  return [...new Set(head && isAncestor(root, sha, head) ? [...tips, head] : tips)];
}

/** The commit of the nearest tag at or behind HEAD, or null when there is none. */
export function latestTagCommit(root: string): string | null {
  const tag = git(root, "describe", "--tags", "--abbrev=0", "HEAD");
  return tag ? resolveRef(root, `refs/tags/${tag}`) : null;
}

/** The folders of every worktree of this repo, or null when git can't say. */
export function worktrees(root: string): string[] | null {
  const lines = gitLines(root, "worktree", "list", "--porcelain");
  return lines && lines.filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
}

/** ISO committer date of a commit. */
/**
 * When a file last changed in git: its newest commit's date (YYYY-MM-DD), or
 * null when never committed; `edited` when it has changes not committed.
 */
export function fileUpdated(root: string, file: string): { date: string | null; edited: boolean } {
  const date = git(root, "log", "-1", "--format=%cs", "--", file) || null;
  const status = git(root, "status", "--porcelain", "--", file);
  return { date, edited: status === null || status.length > 0 };
}

export function commitDate(root: string, sha: string): string {
  return git(root, "log", "-1", "--format=%cI", sha, "--") ?? "";
}

/**
 * Files that differ between two commits under `paths`. `[]` means unchanged.
 * `null` means unknown (no paths, a missing commit, or a git error): never carry then.
 */
export function pathsChanged(root: string, from: string, to: string, paths: string[]): string[] | null {
  if (paths.length === 0 || !commitExists(root, from)) return null;
  return gitLines(root, "diff", "--name-only", from, to, "--", ...paths);
}

/**
 * Whether any tracked file at `commit` matches `paths`. A pathspec that matches
 * nothing (a typo, a moved file) makes every diff look unchanged.
 * `null` means unknown (no paths, a missing commit, or a git error).
 */
export function pathsMatchFiles(root: string, commit: string, paths: string[]): boolean | null {
  if (paths.length === 0 || !commitExists(root, commit)) return null;
  const empty = spawnSync("git", ["hash-object", "-t", "tree", "--stdin"], { cwd: root, input: "", encoding: "utf8" });
  if (empty.status !== 0) return null;
  // Against the empty tree, a diff lists every tracked file under the paths.
  const r = spawnSync("git", ["diff", "--quiet", empty.stdout.trim(), commit, "--", ...paths], { cwd: root });
  return r.status === 1 ? true : r.status === 0 ? false : null;
}

/**
 * Whether the working tree has uncommitted changes (untracked files included)
 * under `paths`. `null` means unknown (no paths or a git error): treat as dirty.
 */
export function pathsDirty(root: string, paths: string[]): boolean | null {
  if (paths.length === 0) return null;
  const out = git(root, "status", "--porcelain", "--untracked-files=normal", "--", ...paths);
  return out === null ? null : out.length > 0;
}

/** First-parent commits in the range, newest first, with their subjects. */
export function mergeMessages(root: string, from: string, to: string): { sha: string; subject: string }[] {
  const lines = gitLines(root, "log", "--first-parent", "--format=%H%x09%s", `${from}..${to}`) ?? [];
  return lines.map((l) => {
    const tab = l.indexOf("\t");
    return { sha: l.slice(0, tab), subject: l.slice(tab + 1) };
  });
}

export function originUrl(root: string): string | null {
  return git(root, "remote", "get-url", "origin") || null;
}

/**
 * The repo's name for people: the last path segment of the origin URL without
 * `.git`, else the folder's name. Only the path is read, so a credential in
 * the URL is never part of it.
 */
export function repoName(root: string): string {
  const url = originUrl(root)?.trim() ?? "";
  let path = url;
  if (url.includes("://")) {
    try {
      path = new URL(url).pathname;
    } catch {
      path = "";
    }
  } else {
    // scp-like (user@host:owner/name.git) or a local path. Nothing before the
    // last "@" is read: it may hold a credential.
    const host = url.slice(url.lastIndexOf("@") + 1);
    path = /^[^/]*:/.test(host) ? host.slice(host.indexOf(":") + 1) : url.includes("@") ? "" : url;
  }
  const raw = path.split("/").filter(Boolean).pop()?.replace(/\.git$/, "") ?? "";
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded after all.
  }
  return name || basename(root);
}

/**
 * Where a checklist's checks come from, for the line above its title: repo,
 * the PR when one is open for the branch (else the branch), commit.
 */
export function pageContext(g: GitState, pr: number | null, extra: string[] = []): string[] {
  if (g.commit === "0000000") return extra;
  return [repoName(g.root), pr ? `PR ${pr}` : `branch ${g.branch}`, g.commit.slice(0, 7), ...extra];
}
