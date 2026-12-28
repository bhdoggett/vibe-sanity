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
  // Git has neither commit, so only the dates are left to go by.
  assert.equal(s.clean("--keep", "0", "--gone").code, 0);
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

/** Main with a numbered file, and helpers that date commits and save runs 119 days old. */
function shipping() {
  const s = setup();
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const g = (...args: string[]) => git(s.repo, { GIT_COMMITTER_DATE: ago(110).toISOString() }, ...args);
  const commit = (file: string, text: string, msg: string) => {
    writeFileSync(join(s.repo, file), text);
    g("add", file);
    g("commit", "-q", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  const edit = (...changes: [number, string][]) => {
    for (const [n, text] of changes) lines[n - 1] = text;
    return lines.join("\n") + "\n";
  };
  const save = (branch: string, sha: string, checkedAt?: string) => {
    const src = mkdtempSync(join(tmpdir(), "vs-src-"));
    const run = { ...newRun({ title: branch, branch, commit: sha, dirty: false }), created_at: ago(119).toISOString() };
    if (checkedAt) {
      run.sections = [{ heading: "A", items: [{ id: "x", text: "X", origin: "diff", evidence: [{ kind: "code", origin: "verifier", summary: "s", text: "t", commit: checkedAt }] }] }] as typeof run.sections;
    }
    writeFileSync(join(src, "run.json"), JSON.stringify(run));
    s.store.save(src);
    const name = runFolderName(branch, sha);
    for (const f of ["run.json", "page-state.json"]) utimesSync(join(s.store.read(name)!.dir, f), ago(119), ago(119));
    return name;
  };
  commit("a.txt", edit(), "base");
  const squash = (branch: string) => {
    g("checkout", "-q", "main");
    g("merge", "-q", "--squash", branch);
    g("commit", "-q", "-m", `${branch} (#1)`);
  };
  return { ...s, g, commit, edit, save, squash };
}

test("clean deletes the saved run of a squash-merged PR that is in the last tag", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "feat");
  s.commit("a.txt", s.edit([30, "feature"]), "one");
  const tip = s.commit("b.txt", "new\n", "two");
  s.save("feat", tip);
  s.g("checkout", "-q", "main");
  // Main moved on in the same file, so the squash sits on other line numbers.
  const base = s.g("show", "main:a.txt");
  s.commit("a.txt", `top\n${base}\n`, "other work");
  s.squash("feat");
  s.commit("a.txt", s.g("show", "main:a.txt").replace("line 5", "later") + "\n", "later");
  s.g("tag", "v1");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), []);
});

test("clean deletes the saved run of a rebase-merged PR that is in the last tag", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "feat");
  const one = s.commit("a.txt", s.edit([30, "feature"]), "one");
  const two = s.commit("b.txt", "new\n", "two");
  s.save("feat", two);
  s.g("checkout", "-q", "main");
  s.commit("c.txt", "c\n", "other work");
  s.g("cherry-pick", one, two);
  s.g("tag", "v1");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), []);
});

test("clean finds a squash merge that also has fixes made after the run began", () => {
  for (const deleted of [false, true]) {
    const s = shipping();
    s.g("checkout", "-q", "-b", "feat");
    const began = s.commit("a.txt", s.edit([30, "feature"]), "one");
    const fixed = s.commit("a.txt", s.edit([30, "feature, fixed"]), "fix");
    // With the branch gone, only the recheck's evidence names the later commit.
    s.save("feat", began, deleted ? fixed : undefined);
    s.squash("feat");
    s.g("tag", "v1");
    if (deleted) s.g("branch", "-D", "feat");
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [], deleted ? "branch deleted" : "branch kept");
  }
});

test("clean keeps the saved run of a PR squash-merged after the last tag, or only partly in it", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "late");
  const late = s.save("late", s.commit("a.txt", s.edit([30, "late"]), "late"));
  s.g("checkout", "-q", "main");
  s.g("checkout", "-q", "-b", "part");
  const one = s.commit("b.txt", "one\n", "one");
  const part = s.save("part", s.commit("c.txt", "two\n", "two"));
  s.g("checkout", "-q", "main");
  s.g("cherry-pick", one);
  s.g("tag", "v1");
  s.squash("late");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [late, part].sort());
});

test("clean keeps the saved run of a branch that brings back a change the tag had reverted", () => {
  const s = shipping();
  const first = s.commit("b.txt", "new\n", "feature");
  s.g("revert", "--no-edit", first);
  s.g("checkout", "-q", "-b", "again");
  const again = s.save("again", s.commit("b.txt", "new\n", "feature again"));
  s.g("checkout", "-q", "main");
  s.commit("c.txt", "c\n", "release");
  s.g("tag", "v1");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [again]);
});

test("clean keeps the saved run of a PR whose binary file differs from the one in the tag", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "icon");
  const icon = s.save("icon", s.commit("i.bin", "\0one", "icon"));
  s.g("checkout", "-q", "main");
  s.commit("i.bin", "\0two", "another icon");
  s.g("tag", "v1");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [icon]);
});

test("clean keeps the saved run of a squash-merged PR that was reverted before the last tag", () => {
  for (const after of ["nothing", "same lines edited"]) {
    const s = shipping();
    s.g("checkout", "-q", "-b", "feat");
    const feat = s.save("feat", s.commit("a.txt", s.edit([30, "feature"]), "one"));
    s.squash("feat");
    s.g("revert", "--no-edit", "HEAD");
    if (after !== "nothing") s.commit("a.txt", s.edit([30, "something else"]), "edit");
    s.g("tag", "v1");
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [feat], after);
  }
});

test("clean keeps the saved run of a PR whose edit is in the tag only at another place in the file", () => {
  for (const after of ["nothing", "the PR's place edited"]) {
    const s = shipping();
    const block = (name: string, n: number) => `${name}:\n  a: 1\n  b: 2\n  c: 3\n  retries: ${n}\n  d: 4\n  e: 5\n  f: 6\n`;
    s.commit("c.yml", block("web", 0) + block("api", 0), "config");
    s.g("checkout", "-q", "-b", "api");
    const api = s.save("api", s.commit("c.yml", block("web", 0) + block("api", 3), "api"));
    s.g("checkout", "-q", "main");
    s.commit("c.yml", block("web", 3) + block("api", 0), "web");
    if (after !== "nothing") s.commit("c.yml", block("web", 3) + block("api", 7), "api otherwise");
    s.g("tag", "v1");
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [api], after);
  }
});

test("clean keeps a run whose first commit is in the last tag but whose later checks are not", () => {
  for (const how of ["--squash", "--no-ff"]) {
    const s = shipping();
    s.g("checkout", "-q", "-b", "feat");
    const began = s.commit("a.txt", s.edit([30, "feature"]), "one");
    s.g("checkout", "-q", "main");
    s.commit("c.txt", "c\n", "other work");
    s.g("merge", "-q", how, "feat");
    if (how === "--squash") s.g("commit", "-q", "-m", "feat (#1)");
    s.g("tag", "v1");
    s.g("checkout", "-q", "feat");
    const feat = s.save("feat", began, s.commit("b.txt", "more\n", "two"));
    s.g("checkout", "-q", "main");
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [feat], how);
  }
});

test("clean keeps the saved run of a PR taken out again by hand before the last tag", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "feat");
  const feat = s.save("feat", s.commit("a.txt", s.edit([30, "feature"]), "one"));
  s.squash("feat");
  s.commit("a.txt", s.edit([31, "next to it"]), "edit");
  s.commit("a.txt", s.edit([30, "line 30"], [32, "and another edit"]), "take it out by hand");
  s.g("tag", "v1");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [feat]);
});

/** Makes git drop every commit no branch or tag holds, as it does by itself weeks after a branch is deleted. */
function dropCommits(s: ReturnType<typeof shipping>) {
  s.g("reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  s.g("gc", "-q", "--prune=now");
}

test("clean keeps a saved run whose commits git has dropped, says so, and deletes it with --gone", () => {
  for (const what of ["all", "the later one"]) {
    const s = shipping();
    s.g("checkout", "-q", "-b", "feat");
    const began = s.commit("a.txt", s.edit([30, "feature"]), "one");
    if (what !== "all") {
      s.g("checkout", "-q", "main");
      s.g("merge", "-q", "--no-ff", "feat");
      s.g("checkout", "-q", "feat");
    }
    const feat = s.save("feat", began, s.commit("b.txt", "more\n", "two"));
    s.g("checkout", "-q", "main");
    s.commit("c.txt", "c\n", "release");
    s.g("tag", "v1");
    s.g("branch", "-D", "feat");
    dropCommits(s);
    const r = s.clean("--keep", "0");
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(s.saved(), [feat], what);
    assert.match(r.out, /Kept 1 saved run whose commits git no longer has.*--gone/, what);
    assert.equal(s.clean("--keep", "0", "--gone", "--days", "150").code, 0);
    assert.deepEqual(s.saved(), [feat], "--gone still follows --days");
    const gone = s.clean("--keep", "0", "--gone");
    assert.deepEqual(s.saved(), [], what);
    assert.doesNotMatch(gone.out, /Kept/);
  }
});

test("clean keeps the saved run of a PR that a merge driver would leave out", () => {
  for (const driver of ["ours", "union", "default"]) {
    const s = shipping();
    if (driver !== "default") s.commit(".gitattributes", `a.txt merge=${driver}\n`, "attributes");
    s.g("checkout", "-q", "-b", "feat");
    // Taking a line out: a union merge puts it back when main edited it.
    const text = driver === "union" ? s.edit().replace("line 30\n", "") : s.edit([30, "feature"]);
    const feat = s.save("feat", s.commit("a.txt", text, "one"));
    s.g("checkout", "-q", "main");
    s.commit("a.txt", s.edit([30, driver === "union" ? "line 30 edited" : "line 30"], [5, "other"]), "other");
    s.g("tag", "v1");
    if (driver !== "union") s.g("config", "merge.keepours.driver", "true");
    if (driver === "ours") s.g("config", "merge.ours.driver", "true");
    if (driver === "default") s.g("config", "merge.default", "keepours");
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [feat], driver);
  }
});

test("clean keeps the run of a PR whose checked commit was copied into the tag while the rest of it was not", () => {
  for (const state of ["open", "merged, branch deleted"]) {
    const s = shipping();
    s.g("checkout", "-q", "-b", "feat");
    const one = s.commit("a.txt", s.edit([30, "feature"]), "one");
    const feat = s.save("feat", one);
    s.commit("b.txt", "more\n", "two");
    s.g("checkout", "-q", "main");
    s.commit("c.txt", "c\n", "other work");
    s.g("cherry-pick", one);
    s.g("tag", "v1");
    if (state !== "open") {
      s.g("merge", "-q", "--no-ff", "feat");
      s.g("branch", "-D", "feat");
    }
    assert.equal(s.clean("--keep", "0").code, 0);
    assert.deepEqual(s.saved(), [feat], state);
  }
});

test("clean keeps the run of a PR partly copied into the tag when its branch was rebased since", () => {
  const s = shipping();
  s.g("checkout", "-q", "-b", "feat");
  const one = s.commit("a.txt", s.edit([30, "feature"]), "one");
  const feat = s.save("feat", one);
  s.g("checkout", "-q", "main");
  s.commit("c.txt", "c\n", "other work");
  s.g("cherry-pick", one);
  s.g("tag", "v1");
  s.g("checkout", "-q", "feat");
  s.g("rebase", "-q", "main");
  s.commit("b.txt", "more\n", "two");
  s.g("checkout", "-q", "main");
  assert.equal(s.clean("--keep", "0").code, 0);
  assert.deepEqual(s.saved(), [feat]);
});
