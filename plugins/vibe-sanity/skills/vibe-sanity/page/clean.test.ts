import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type HistoryStore, storeFor } from "./history.ts";
import { newRun, runFolderName } from "./run.ts";

const CLI = new URL("./cli.ts", import.meta.url).pathname;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

function git(cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo whose only commit is 200 days old, with its own history store. */
function setup() {
  const repo = mkdtempSync(join(tmpdir(), "vs-clean-"));
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  git(repo, {}, "init", "-q", "-b", "main");
  git(repo, { GIT_COMMITTER_DATE: ago(200).toISOString() }, "commit", "-q", "--allow-empty", "-m", "start");
  const env = { VIBE_SANITY_DATA: data };
  const store = storeFor(repo, env);
  const runs = join(repo, ".vibe-sanity", "runs");
  const clean = (...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, "clean", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { repo, data, store, runs, clean, saved: () => store.list().map((r) => r.name).sort() };
}

const shaOf = (n: number) => String(n).padStart(7, "0") + "a".repeat(33);

/** A run folder last touched `days` ago, with 2 kB of evidence. */
function runFolder(parent: string, branch: string, n: number, days: number): string {
  const name = runFolderName(branch, shaOf(n));
  const dir = join(parent, name);
  mkdirSync(join(dir, "evidence"), { recursive: true });
  writeFileSync(join(dir, "evidence", "a.gif"), "x".repeat(2000));
  const run = { ...newRun({ title: name, branch, commit: shaOf(n), dirty: false }), created_at: ago(days).toISOString() };
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  utimesSync(join(dir, "run.json"), ago(days), ago(days));
  return name;
}

/** A saved run last touched `days` ago. */
function savedRun(s: { store: HistoryStore }, branch: string, n: number, days: number): string {
  const src = mkdtempSync(join(tmpdir(), "vs-src-"));
  const name = runFolder(src, branch, n, days);
  s.store.save(join(src, name));
  for (const f of ["run.json", "page-state.json"]) utimesSync(join(s.store.read(name)!.dir, f), ago(days), ago(days));
  return name;
}

test("clean deletes old run folders, and keeps recent ones, each branch's newest, and ones being served", () => {
  const s = setup();
  const old = runFolder(s.runs, "feat", 1, 90);
  const recent = runFolder(s.runs, "feat", 2, 5);
  const newestOfItsBranch = runFolder(s.runs, "idle", 3, 90);
  const served = runFolder(s.runs, "feat", 4, 90);
  writeFileSync(join(s.runs, served, "serving.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1/", started_at: "" }));
  const touched = runFolder(s.runs, "feat", 5, 90);
  writeFileSync(join(s.runs, touched, "page-state.json"), "{}");
  const r = s.clean();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(s.runs).sort(), [recent, newestOfItsBranch, served, touched].sort());
  assert.match(r.out, new RegExp(`${old} .*kB`));
  assert.match(r.out, /Deleted 1 run folder and 0 saved runs, \d/);
});

test("clean --dry-run lists the same and deletes nothing", () => {
  const s = setup();
  const old = runFolder(s.runs, "feat", 1, 90);
  runFolder(s.runs, "feat", 2, 5);
  const saved = savedRun(s, "feat", 1, 90);
  const r = s.clean("--dry-run", "--keep", "0");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Would delete 1 run folder and 1 saved run, /);
  assert.ok(existsSync(join(s.runs, old)));
  assert.deepEqual(s.saved(), [saved]);
});

test("clean leaves folders it can't read as a run", () => {
  const s = setup();
  mkdirSync(join(s.runs, "mine"), { recursive: true });
  writeFileSync(join(s.runs, "mine", "notes.txt"), "keep me");
  const r = s.clean("--days", "0");
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(join(s.runs, "mine", "notes.txt")));
  assert.match(r.out, /Left alone: mine \(no readable run\.json\)/);
});

test("clean keeps the newest saved runs and those newer than --days", () => {
  const s = setup();
  savedRun(s, "a", 1, 90);
  const b = savedRun(s, "b", 2, 80);
  const c = savedRun(s, "c", 3, 70);
  assert.equal(s.clean("--keep", "2").code, 0);
  assert.deepEqual(s.saved(), [b, c]);
  assert.equal(s.clean("--keep", "0", "--days", "75").code, 0);
  assert.deepEqual(s.saved(), [c]);
});

test("clean keeps saved runs since the last tag: the next release run needs them", () => {
  const s = setup();
  git(s.repo, { GIT_COMMITTER_DATE: ago(100).toISOString() }, "commit", "-q", "--allow-empty", "-m", "release");
  git(s.repo, {}, "tag", "v1");
  savedRun(s, "a", 1, 120);
  const unreleased = savedRun(s, "b", 2, 90);
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [unreleased]);
});

test("clean keeps saved runs a release run was started from while its folder exists, in any worktree", () => {
  const s = setup();
  const tree = join(mkdtempSync(join(tmpdir(), "vs-tree-")), "wt");
  git(s.repo, {}, "worktree", "add", "-q", "-b", "rel", tree);
  const needed = savedRun(s, "a", 1, 120);
  savedRun(s, "b", 2, 110);
  const release = runFolder(join(tree, ".vibe-sanity", "runs"), "rel", 9, 100);
  s.store.writeStart(release, { since: "v0", head: shaOf(9), checks: [{ id: "x", source_run: needed, saved_id: "x", text: "X", carried: true }] });
  const start = join(s.data, "repos", readdirSync(join(s.data, "repos"))[0], "starts", `${release}.json`);
  utimesSync(start, ago(100), ago(100));
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [needed]);
  // Its folder gone and the start old: nothing uses it. The start itself stays.
  rmSync(join(tree, ".vibe-sanity"), { recursive: true });
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), []);
  assert.ok(existsSync(start));
});

test("clean refuses a bad or missing number, an unknown flag and a stray argument, and deletes nothing", () => {
  const s = setup();
  const old = runFolder(s.runs, "feat", 1, 90);
  runFolder(s.runs, "feat", 2, 5);
  for (const args of [["--days"], ["--days", "x"], ["--days", "-1"], ["--keep", "1.5"], ["--dryrun"], ["--dry-run=1"], [old]]) {
    const r = s.clean(...args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.err, /clean/, args.join(" "));
  }
  assert.ok(existsSync(join(s.runs, old)));
});

test("clean keeps the saved run of a PR verified before the last tag but not in it", () => {
  const s = setup();
  const commit = (days: number, msg: string) => {
    git(s.repo, { GIT_COMMITTER_DATE: ago(days).toISOString() }, "commit", "-q", "--allow-empty", "-m", msg);
    return git(s.repo, {}, "rev-parse", "HEAD");
  };
  const save = (branch: string, sha: string, days: number) => {
    const src = mkdtempSync(join(tmpdir(), "vs-src-"));
    const run = { ...newRun({ title: branch, branch, commit: sha, dirty: false }), created_at: ago(days).toISOString() };
    writeFileSync(join(src, "run.json"), JSON.stringify(run));
    s.store.save(src);
    const name = runFolderName(branch, sha);
    for (const f of ["run.json", "page-state.json"]) utimesSync(join(s.store.read(name)!.dir, f), ago(days), ago(days));
    return name;
  };
  const inTag = commit(130, "shipped");
  git(s.repo, {}, "checkout", "-q", "-b", "late");
  const late = commit(120, "late work");
  git(s.repo, {}, "checkout", "-q", "main");
  commit(100, "release");
  git(s.repo, {}, "tag", "v1");
  // A file named like the tag must not make git's date lookup ambiguous.
  writeFileSync(join(s.repo, "v1"), "x");
  save("shipped", inTag, 129);
  const needed = save("late", late, 119);
  const newer = savedRun(s, "gone", 7, 90);
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [needed, newer].sort());
});
