/** The few git facts a run records. Every call tolerates a folder that is not a repo. */
import { spawnSync } from "node:child_process";
import { basename } from "node:path";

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
 * What changes between two commits under `paths` (all files when empty), as
 * text that is the same wherever the change was applied: no line numbers and
 * no blob ids. "" when nothing changes, null when git can't say.
 */
function patchText(root: string, from: string, to: string, paths: string[]): string | null {
  // Bytes as latin1: files that aren't UTF-8 must not come out alike.
  const r = spawnSync(
    "git",
    ["--literal-pathspecs", "diff-tree", "-p", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", from, to, "--", ...paths],
    { cwd: root, encoding: "latin1", maxBuffer: 256 * 1024 * 1024 },
  );
  if (r.status !== 0) return null;
  // Lines of the files themselves start with " ", "+" or "-", so these are only git's own.
  return r.stdout.replace(/^index .*\n/gm, "").replace(/^@@ .*$/gm, "@@");
}

/** What merging `tip` into `into` would do; "unknown" on a git error or a git without `merge-tree --write-tree` (before 2.38). */
function mergeEffect(root: string, into: string, tip: string): "nothing" | "changes" | "conflict" | "unknown" {
  const r = spawnSync("git", ["merge-tree", "--write-tree", "--no-messages", into, tip], { cwd: root, encoding: "utf8" });
  if (r.status === 1) return "conflict";
  if (r.status !== 0) return "unknown";
  return r.stdout.trim() === git(root, "rev-parse", `${into}^{tree}`) ? "nothing" : "changes";
}

/** A patch's text per file. */
const perFile = (patch: string) => patch.split(/^(?=diff --git )/m).filter(Boolean);

/**
 * Whether the work on a branch up to `tip` is in `target` under other commits:
 * squashed into one, or rebased. False when that can't be shown, for example
 * when a conflict changed the patch on the way in, or it was reverted since.
 */
export function landedAsCopy(root: string, tip: string, target: string): boolean {
  const base = git(root, "merge-base", tip, target);
  if (!base) return false;
  // Still something to merge: it never landed, or was taken out again.
  const now = mergeEffect(root, target, tip);
  if (now === "changes" || now === "unknown") return false;
  const names = git(root, "diff-tree", "-r", "-z", "--name-only", "--no-renames", base, tip);
  const paths = names?.split("\0").filter(Boolean) ?? [];
  const whole = paths.length ? patchText(root, base, tip, paths) : null;
  const undo = paths.length ? patchText(root, tip, base, paths) : null;
  if (!whole || !undo) return false;
  // Only since the branch began: the same change from before it may have been reverted.
  const onTarget = gitLines(root, "--literal-pathspecs", "rev-list", "--first-parent", `${base}..${target}`, "--", ...paths) ?? [];
  const undone = new Set(perFile(undo));
  /** Each patch on the target, with the newest commit that has it. */
  const landed = new Map<string, string>();
  for (const sha of onTarget) {
    const patch = patchText(root, `${sha}^1`, sha, paths);
    if (patch === null) return false;
    // Later edits to the same lines make the merge above a conflict, which hides a revert.
    if (now === "conflict" && perFile(patch).some((p) => undone.has(p))) return false;
    if (!landed.has(patch)) landed.set(patch, sha);
  }
  // The same patch can also fit elsewhere in the file: only when merging the
  // branch right after it does nothing is it this work.
  const at = landed.get(whole);
  if (at && mergeEffect(root, at, tip) === "nothing") return true;
  // Rebased: every commit is there by itself. A merge on the branch may hold
  // changes of its own, so then only the whole patch counts.
  const copies = new Set<string>();
  for (const line of gitLines(root, "rev-list", "--parents", `${base}..${tip}`) ?? []) {
    const [sha, ...parents] = line.split(" ");
    const patch = parents.length === 1 ? patchText(root, parents[0], sha, paths) : null;
    if (patch === "") continue;
    const copy = patch === null ? undefined : landed.get(patch);
    if (!copy) return false;
    copies.add(copy);
  }
  const last = onTarget.find((sha) => copies.has(sha)); // newest first
  return last !== undefined && mergeEffect(root, last, tip) === "nothing";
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
