import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  commitDate,
  commitExists,
  commitsInRange,
  isAncestor,
  mergeMessages,
  originUrl,
  pageContext,
  pathsChanged,
  pathsDirty,
  pathsMatchFiles,
  repoId,
  repoName,
  resolveRef,
} from "./git.ts";

function sh(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function newRepo() {
  const root = mkdtempSync(join(tmpdir(), "vs-git-"));
  sh(root, "init", "-q", "-b", "main");
  sh(root, "commit", "-q", "--allow-empty", "-m", "start");
  return root;
}

function commitFile(root: string, file: string, text: string, msg = file) {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), text);
  sh(root, "add", file);
  sh(root, "commit", "-q", "-m", msg);
  return sh(root, "rev-parse", "HEAD");
}

test("repoId is the same in a worktree", () => {
  const root = newRepo();
  const wt = join(mkdtempSync(join(tmpdir(), "vs-wt-")), "wt");
  sh(root, "worktree", "add", "-q", "-b", "other", wt);
  assert.equal(repoId(root), repoId(wt));
  assert.match(repoId(root), /^[0-9a-f]{40}$/);
});

test("repoId throws without commits", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-git-"));
  sh(root, "init", "-q", "-b", "main");
  assert.throws(() => repoId(root));
});

test("pathsChanged lists changed files, [] when unchanged, null on doubt", () => {
  const root = newRepo();
  const a = commitFile(root, "src/a.ts", "a\n");
  const b = commitFile(root, "src/b.ts", "b\n");
  assert.deepEqual(pathsChanged(root, a, b, ["src/a.ts"]), []);
  assert.deepEqual(pathsChanged(root, a, b, ["src/**"]), ["src/b.ts"]);
  assert.equal(pathsChanged(root, a, b, []), null);
  assert.equal(pathsChanged(root, "0".repeat(40), b, ["src"]), null);
});

test("pathsMatchFiles: true when a pathspec matches a tracked file at the commit, null on doubt", () => {
  const root = newRepo();
  const a = commitFile(root, "src/a.ts", "a\n");
  assert.equal(pathsMatchFiles(root, a, ["src/a.ts"]), true);
  assert.equal(pathsMatchFiles(root, a, ["src/*.ts"]), true);
  assert.equal(pathsMatchFiles(root, a, ["src/typo.ts"]), false);
  assert.equal(pathsMatchFiles(root, a, ["lib", "src/nope"]), false);
  assert.equal(pathsMatchFiles(root, a, []), null);
  assert.equal(pathsMatchFiles(root, "0".repeat(40), ["src"]), null);
});

test("squash merge: tree compare sees no change, the feature tip is not in the range", () => {
  const root = newRepo();
  const base = commitFile(root, "src/a.ts", "0\n");
  sh(root, "checkout", "-q", "-b", "feat");
  commitFile(root, "src/a.ts", "1\n");
  const tip = commitFile(root, "src/a.ts", "2\n");
  sh(root, "checkout", "-q", "main");
  sh(root, "merge", "--squash", "feat");
  sh(root, "commit", "-q", "-m", "squashed feat");
  assert.deepEqual(pathsChanged(root, tip, "HEAD", ["src/a.ts"]), []);
  const range = commitsInRange(root, base, "HEAD");
  assert.equal(range.length, 1);
  assert.ok(!range.includes(tip));
});

test("resolveRef, commitExists, commitDate", () => {
  const root = newRepo();
  const a = commitFile(root, "x.txt", "x\n");
  assert.equal(resolveRef(root, "nope"), null);
  assert.equal(resolveRef(root, "main"), a);
  assert.equal(resolveRef(root, "HEAD"), a);
  assert.equal(commitExists(root, a), true);
  assert.equal(commitExists(root, "0".repeat(40)), false);
  assert.match(commitDate(root, a), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/);
});

test("isAncestor", () => {
  const root = newRepo();
  const a = commitFile(root, "x.txt", "1\n");
  const b = commitFile(root, "x.txt", "2\n");
  assert.equal(isAncestor(root, a, b), true);
  assert.equal(isAncestor(root, b, a), false);
  assert.equal(isAncestor(root, "0".repeat(40), b), false);
});

test("mergeMessages returns first-parent subjects", () => {
  const root = newRepo();
  const base = commitFile(root, "x.txt", "0\n");
  sh(root, "checkout", "-q", "-b", "feat");
  commitFile(root, "y.txt", "y\n", "work on feat");
  sh(root, "checkout", "-q", "main");
  sh(root, "merge", "-q", "--no-ff", "feat", "-m", "Merged in feat (pull request #12)");
  const head = sh(root, "rev-parse", "HEAD");
  assert.deepEqual(mergeMessages(root, base, "HEAD"), [{ sha: head, subject: "Merged in feat (pull request #12)" }]);
});

test("originUrl", () => {
  const root = newRepo();
  assert.equal(originUrl(root), null);
  sh(root, "remote", "add", "origin", "https://example.com/o/r.git");
  assert.equal(originUrl(root), "https://example.com/o/r.git");
});

test("pathsDirty: uncommitted changes under the paths only", () => {
  const root = newRepo();
  commitFile(root, "src/a.ts", "a\n");
  commitFile(root, "src/b.ts", "b\n");
  assert.equal(pathsDirty(root, ["src/a.ts"]), false);
  writeFileSync(join(root, "src/b.ts"), "b2\n");
  assert.equal(pathsDirty(root, ["src/a.ts"]), false);
  assert.equal(pathsDirty(root, ["src/b.ts"]), true);
  assert.equal(pathsDirty(root, ["src"]), true);
  writeFileSync(join(root, "new.ts"), "n\n");
  assert.equal(pathsDirty(root, ["new.ts"]), true, "untracked files count");
  assert.equal(pathsDirty(root, []), null);
  assert.equal(pathsDirty(mkdtempSync(join(tmpdir(), "vs-nogit-")), ["x"]), null);
});

test("repoName: the origin's last path segment without .git, never its credentials; else the folder name", () => {
  const root = newRepo();
  assert.equal(repoName(root), root.split("/").pop());
  const cases: [string, string][] = [
    ["git@github.com:owner/widget.git", "widget"],
    ["https://example.com/owner/widget", "widget"],
    ["https://example.com/owner/widget.git/", "widget"],
    ["https://user:s3cr3t-tok@example.com/owner/widget.git", "widget"],
    ["ssh://git@example.com:7999/team/widget.git", "widget"],
    ["user:SECRET@host:name.git", "name"],
    ["user:SECRET@host:team/my%20widget.git", "my widget"],
    ["https://example.com/team/my%20widget.git", "my widget"],
  ];
  sh(root, "remote", "add", "origin", cases[0][0]);
  for (const [url, name] of cases) {
    sh(root, "remote", "set-url", "origin", url);
    assert.equal(repoName(root), name, url);
  }
  // A URL with nothing after the host gives no name from it; never the credential part.
  sh(root, "remote", "set-url", "origin", "https://user:s3cr3t-tok@example.com");
  assert.equal(repoName(root), root.split("/").pop());
  for (const url of ["user:SECRET@host", "user:SECRET@host:", "x:SECRET@a@host:"]) {
    sh(root, "remote", "set-url", "origin", url);
    assert.doesNotMatch(repoName(root), /SECRET/, url);
  }
});

test("pageContext: repo, then the PR or else the branch, then the short commit", () => {
  const dir = newRepo();
  sh(dir, "remote", "add", "origin", "https://example.invalid/team/thing.git");
  const g = { root: dir, branch: "feature-x", commit: "0123456789abcdef", dirty: false };
  assert.deepEqual(pageContext(g, null, ["round 2"]), ["thing", "branch feature-x", "0123456", "round 2"]);
  assert.deepEqual(pageContext(g, 12), ["thing", "PR 12", "0123456"]);
  assert.deepEqual(pageContext({ root: dir, branch: "none", commit: "0000000", dirty: false }, null), []);
});
