import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkCarried } from "./carry.ts";
import { LocalHistoryStore, storeFor } from "./history.ts";
import type { HistoryStore } from "./history.ts";
import { buildRelease, findSources } from "./release.ts";
import { allRunItems, newRun, runFolderName, sha256File, validateRun } from "./run.ts";
import type { Evidence, Run, RunItem } from "./run.ts";

const CLI = new URL("./cli.ts", import.meta.url).pathname;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFile(root: string, file: string, text: string, msg = file): string {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), text);
  git(root, "add", file);
  git(root, "commit", "-q", "-m", msg);
  return git(root, "rev-parse", "HEAD");
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const NO_HOST_ENV = { VIBE_SANITY_NO_KEYCHAIN: "1" };

/** A log evidence entry for a file kept in the snapshot's evidence folder. */
const logEv = (file: string, content: string, commit: string): Evidence => ({
  kind: "log",
  origin: "verifier",
  summary: `log ${file}`,
  path: `evidence/${file}`,
  sha256: sha256(content),
  commit,
});

function snapRun(branch: string, commit: string, items: RunItem[], extra: Partial<Run> = {}): Run {
  return {
    ...newRun({ title: `${branch} run`, branch, commit, dirty: false }),
    sections: [{ heading: "Core", items }],
    ...extra,
  };
}

/** Saves a run with evidence files into the store; returns its snapshot name. */
function saveSnapshot(store: HistoryStore, run: Run, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "vs-snap-"));
  mkdirSync(join(dir, "evidence"), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "evidence", name), content);
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  store.save(dir);
  return runFolderName(run.branch, run.commit);
}

/** Writes a fake gh that prints the given PR list. */
function fakeGh(prs: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "vs-gh-"));
  const bin = join(dir, "gh");
  writeFileSync(join(dir, "prs.json"), JSON.stringify(prs));
  writeFileSync(bin, `#!/bin/sh\ncat "${join(dir, "prs.json")}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * main: README, src/lock.ts, src/menu.ts, tagged v1. feat/lock changes
 * src/lock.ts (L), feat/menu changes src/menu.ts (M); both are squash-merged
 * into main as "Lock (#7)" and "Menu (#8)".
 */
function githubRepo() {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  commitFile(root, "src/lock.ts", "lock\n");
  const base = commitFile(root, "src/menu.ts", "menu\n");
  git(root, "tag", "v1");
  git(root, "checkout", "-q", "-b", "feat/lock");
  const L = commitFile(root, "src/lock.ts", "lock2\n");
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-q", "-b", "feat/menu");
  const M = commitFile(root, "src/menu.ts", "menu2\n");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--squash", "feat/lock");
  git(root, "commit", "-q", "-m", "Lock (#7)");
  const S7 = git(root, "rev-parse", "HEAD");
  git(root, "merge", "-q", "--squash", "feat/menu");
  git(root, "commit", "-q", "-m", "Menu (#8)");
  const S8 = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", "git@github.com:acme/app.git");
  const gh = fakeGh([
    { number: 7, title: "Lock", headRefName: "feat/lock", mergeCommit: { oid: S7 } },
    { number: 8, title: "Menu", headRefName: "feat/menu", mergeCommit: { oid: S8 } },
    { number: 9, title: "Elsewhere", headRefName: "feat/other", mergeCommit: { oid: "f".repeat(40) } },
  ]);
  return { root, base, L, M, S7, S8, head: S8, gh };
}

/** Saves the PR runs for githubRepo: the checks buildRelease works from. */
function savePrRuns(store: HistoryStore, r: ReturnType<typeof githubRepo>) {
  const lockLog = "POST /lock 200\n";
  const uiLog = "menu opened\n";
  const lock = saveSnapshot(
    store,
    snapRun(
      "feat/lock",
      r.L,
      [
        { id: "lock-route", text: "Lock route returns 200", origin: "review", surface: "api", risk: "high", status: "pass", note: "read back", paths: ["src/lock.ts"], evidence: [logEv("lock.log", lockLog, r.L)] },
        { id: "lock-menu", text: "Lock shows in the menu", steps: ["Open the menu", "See Lock"], origin: "review", surface: "api", risk: "medium", status: "pass", note: "seen", paths: ["src/menu.ts"], evidence: [logEv("ui.log", uiLog, r.L)] },
        { id: "x", text: "Lock x", origin: "review", paths: ["README"], evidence: [] },
      ],
      { not_covered: ["Old browsers"] },
    ),
    { "lock.log": lockLog, "ui.log": uiLog },
  );
  const menu = saveSnapshot(
    store,
    snapRun("feat/menu", r.M, [
      { id: "x", text: "Menu x", origin: "review", paths: ["README"], evidence: [] },
      { id: "menu-gone", text: "Menu readme check", origin: "review", status: "pass", paths: ["README"], evidence: [logEv("gone.log", "gone\n", r.M)] },
    ]),
    { "gone.log": "gone\n" },
  );
  // Review Focus 4: the evidence file is missing from the snapshot.
  rmSync(join(store.read(menu)!.dir, "evidence", "gone.log"));
  return { lock, menu };
}

const newStore = (): HistoryStore => new LocalHistoryStore(mkdtempSync(join(tmpdir(), "vs-store-")));

// ---- findSources ----

test("findSources with GitHub: both squash-merged PRs, their runs, no old or release snapshots", async () => {
  const r = githubRepo();
  const store = newStore();
  const { lock, menu } = savePrRuns(store, r);
  // A reused branch name from before v1, and a release run on the same branch: never sources.
  const old = saveSnapshot(store, snapRun("feat/menu", r.base, [{ id: "old-check", text: "Old", origin: "review", evidence: [] }], { created_at: "2020-01-01T00:00:00.000Z" }));
  const rel = saveSnapshot(store, snapRun("feat/lock", r.base, [{ id: "rel-only", text: "Release", origin: "review", evidence: [] }], { since: "v0", created_at: new Date(Date.now() + 1000).toISOString() }));

  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: r.gh });
  assert.deepEqual(s.prs.map((p) => [p.number, p.title, p.branch, p.sha]), [
    [7, "Lock", "feat/lock", r.S7],
    [8, "Menu", "feat/menu", r.S8],
  ]);
  const names = s.runs.map((x) => x.name);
  assert.deepEqual(names, [lock, menu]);
  assert.ok(!names.includes(old) && !names.includes(rel));
  assert.deepEqual(s.unmatched, []);
  assert.doesNotMatch(s.hostNote, /matched from git history/);

  const base = newRun({ title: "Release", branch: "main", commit: r.head, dirty: false });
  const { run } = buildRelease(base, mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, r.root);
  assert.deepEqual(run.sections.map((x) => x.heading), ["PR #7: Lock", "PR #8: Menu"]);
  assert.ok(!allRunItems(run).some((i) => i.id === "old-check" || i.id === "rel-only"));
});

test("findSources falls back to git history when gh fails, and says why", async () => {
  const r = githubRepo();
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, newStore(), { ...NO_HOST_ENV, VIBE_SANITY_GH: "/nonexistent/gh" });
  assert.equal(s.hostNote, "GitHub: gh not available; matched from git history");
  assert.equal(s.unmatched.length, 2, "two squash commits with no PR found");
});

test("findSources without a host matches merge messages and saved ancestor runs; counts squash commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  git(root, "tag", "v1");
  const v1 = git(root, "rev-parse", "v1");
  const branches: [string, string][] = [
    ["feat/x", "Merged in feat/x (pull request #12)"],
    ["feat-y", "Merge pull request #3 from acme/feat-y"],
    ["feat-z", "Merge branch 'feat-z'"],
  ];
  const tips: Record<string, string> = {};
  for (const [b, msg] of branches) {
    git(root, "checkout", "-q", "-b", b);
    tips[b] = commitFile(root, `${b.replace("/", "-")}.txt`, "x\n");
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--no-ff", b, "-m", msg);
  }
  // A fast-forwarded branch with a saved run: found because its commit is an ancestor of HEAD.
  git(root, "checkout", "-q", "-b", "ff");
  const F = commitFile(root, "ff.txt", "f\n");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--ff-only", "ff");
  // A squash commit nothing explains.
  commitFile(root, "sq.txt", "s\n", "Squashed thing (#20)");
  const head = git(root, "rev-parse", "HEAD");

  const store = newStore();
  const nx = saveSnapshot(store, snapRun("feat/x", tips["feat/x"], [{ id: "x", text: "X one", origin: "review", evidence: [] }]));
  saveSnapshot(store, snapRun("feat-y", tips["feat-y"], [{ id: "y", text: "Y", origin: "review", evidence: [] }]));
  const nz = saveSnapshot(store, snapRun("feat-z", tips["feat-z"], [{ id: "x", text: "X two", origin: "review", evidence: [] }]));
  const nf = saveSnapshot(store, snapRun("ff", F, [{ id: "f", text: "F", origin: "review", evidence: [] }]));
  // A run on an older commit (an ancestor of v1) is not a source.
  saveSnapshot(store, snapRun("ancient", v1, [{ id: "ancient", text: "A", origin: "review", evidence: [] }]));

  const s = await findSources(root, v1, head, store, NO_HOST_ENV);
  assert.equal(s.hostNote, "no PR host: not configured; matched from git history");
  assert.deepEqual(
    s.prs.map((p) => [p.number, p.branch]),
    [[12, "feat/x"], [3, "feat-y"], [undefined, "feat-z"], [undefined, "ff"]],
  );
  assert.equal(s.unmatched.length, 1);
  assert.match(s.unmatched[0], /Squashed thing \(#20\)/);
  assert.ok(s.runs.some((x) => x.name === nf));
  assert.ok(!s.runs.some((x) => x.run.branch === "ancient"));

  const { run, start } = buildRelease(newRun({ title: "R", branch: "main", commit: head, dirty: false }), mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, root);
  assert.deepEqual(run.sections.map((x) => x.heading), ["PR #12: feat/x", "PR #3: feat-y", "feat-z", "ff"]);
  const ids = allRunItems(run).map((i) => i.id);
  assert.deepEqual(ids, ["x", "y", "x-feat-z", "f"]);
  assert.deepEqual(start.checks.find((c) => c.id === "x-feat-z"), { id: "x-feat-z", source_run: nz, saved_id: "x", text: "X two", carried: false });
  assert.equal(start.checks.find((c) => c.id === "x")!.source_run, nx);
});

test("findSources never puts a Bitbucket token in its note", async () => {
  const r = githubRepo();
  git(r.root, "remote", "set-url", "origin", "git@bitbucket.org:acme/app.git");
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, newStore(), {
    ...NO_HOST_ENV,
    VIBE_SANITY_BITBUCKET_EMAIL: "me@example.com",
    VIBE_SANITY_BITBUCKET_TOKEN: "sekrit-token-value",
    VIBE_SANITY_BITBUCKET_API: "http://127.0.0.1:9/2.0",
  });
  assert.match(s.hostNote, /^Bitbucket: .*; matched from git history$/);
  assert.doesNotMatch(s.hostNote, /sekrit|me@example/);
});

// ---- buildRelease ----

test("buildRelease carries unchanged passes with their evidence and copies the rest to run again", async () => {
  const r = githubRepo();
  const store = newStore();
  const { lock, menu } = savePrRuns(store, r);
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: r.gh });
  const out = mkdtempSync(join(tmpdir(), "vs-out-"));
  const base = newRun({ title: "Release", branch: "main", commit: r.head, dirty: false });
  const { run, start } = buildRelease(base, out, "v1", s, r.root);
  const byId = (id: string) => allRunItems(run).find((i) => i.id === id)!;

  assert.equal(run.since, "v1");
  assert.equal(start.since, "v1");
  assert.equal(start.head, r.head);

  // Unchanged paths: carried with status, note, evidence copied under evidence/carried/<run>/.
  const carried = byId("lock-route");
  assert.equal(carried.status, "pass");
  assert.equal(carried.note, "read back");
  assert.deepEqual(carried.carried, { run: lock, branch: "feat/lock", pr: 7, commit: r.L });
  assert.equal(carried.evidence[0].path, `evidence/carried/${lock}/lock.log`);
  assert.equal(carried.evidence[0].sha256, sha256("POST /lock 200\n"));
  assert.equal(carried.evidence[0].commit, r.L);
  assert.equal(sha256File(join(out, carried.evidence[0].path!)), carried.evidence[0].sha256);

  // Changed paths: copied to run again, without status, note or evidence.
  assert.deepEqual(byId("lock-menu"), {
    id: "lock-menu",
    text: "Lock shows in the menu",
    steps: ["Open the menu", "See Lock"],
    origin: "review",
    surface: "api",
    risk: "medium",
    paths: ["src/menu.ts"],
    evidence: [],
  });
  assert.ok(!existsSync(join(out, "evidence/carried", lock, "ui.log")));

  // Review Focus 4: missing snapshot evidence → run again, no throw.
  assert.equal(byId("menu-gone").status, undefined);
  assert.equal(byId("menu-gone").carried, undefined);

  // Same id, different text: the second gets the PR number.
  assert.equal(byId("x").text, "Lock x");
  assert.equal(byId("x-pr8").text, "Menu x");

  assert.deepEqual(run.not_covered, ["PR #7: Old browsers"]);

  assert.deepEqual(
    start.checks.map((c) => [c.id, c.source_run, c.saved_id, c.carried]),
    [
      ["lock-route", lock, "lock-route", true],
      ["lock-menu", lock, "lock-menu", false],
      ["x", lock, "x", false],
      ["x-pr8", menu, "x", false],
      ["menu-gone", menu, "menu-gone", false],
    ],
  );
  assert.deepEqual(start.checks[1], {
    id: "lock-menu",
    source_run: lock,
    saved_id: "lock-menu",
    text: "Lock shows in the menu",
    steps: ["Open the menu", "See Lock"],
    paths: ["src/menu.ts"],
    carried: false,
  });

  // The built run is valid, and its carried items stand up against the store.
  writeFileSync(join(out, "run.json"), JSON.stringify(run));
  assert.deepEqual(validateRun(run, { dir: out }), []);
  const name = "main-" + r.head.slice(0, 7);
  store.writeStart(name, start);
  assert.deepEqual(checkCarried(run, name, r.root, store), []);
});

test("buildRelease: for a branch with several runs, the newest result wins", async () => {
  const r = githubRepo();
  const store = newStore();
  savePrRuns(store, r);
  // A newer feat/lock run where lock-route failed.
  git(r.root, "checkout", "-q", "feat/lock");
  const L2 = commitFile(r.root, "notes.txt", "n\n");
  git(r.root, "checkout", "-q", "main");
  const newer = saveSnapshot(
    store,
    snapRun("feat/lock", L2, [{ id: "lock-route", text: "Lock route returns 200", origin: "review", status: "fail", paths: ["src/lock.ts"], evidence: [logEv("f.log", "500\n", L2)] }], {
      created_at: new Date(Date.now() + 1000).toISOString(),
    }),
    { "f.log": "500\n" },
  );
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: r.gh });
  const { run, start } = buildRelease(newRun({ title: "R", branch: "main", commit: r.head, dirty: false }), mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, r.root);
  const it = allRunItems(run).find((i) => i.id === "lock-route")!;
  assert.equal(it.status, undefined);
  assert.equal(start.checks.find((c) => c.id === "lock-route")!.source_run, newer);
  assert.equal(allRunItems(run).filter((i) => i.id.startsWith("lock-route")).length, 1);
});

// ---- CLI ----

function cli(cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...NO_HOST_ENV, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("init --since v1 builds the release run, prints what it found and writes the start", async () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const store = storeFor(r.root, { VIBE_SANITY_DATA: data });
  const { lock, menu } = savePrRuns(store, r);
  const env = { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh };

  const res = cli(r.root, env, "init", "--since", "v1");
  assert.equal(res.code, 0, res.err);
  const dir = res.out.trim();
  const name = runFolderName("main", r.head);
  assert.ok(dir.endsWith(name));
  assert.match(res.err, /PR #7: Lock \(feat\/lock\)/);
  assert.match(res.err, /PR #8: Menu \(feat\/menu\)/);
  assert.ok(res.err.includes(lock) && res.err.includes(menu));
  assert.match(res.err, /Carried 1 of 5 checks/);
  assert.match(res.err, /Commits not matched to a PR: none/);

  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  assert.equal(run.since, "v1");
  assert.equal(cli(r.root, env, "validate", dir).code, 0);
  const startFile = join(data, "repos", git(r.root, "rev-list", "--max-parents=0", "HEAD"), "starts", `${name}.json`);
  assert.ok(existsSync(startFile));
  assert.deepEqual(checkCarried(run, name, r.root, store), []);
});

test("init --since lists the commits it could not match", () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const res = cli(r.root, { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: "/nonexistent/gh" }, "init", "--since", "v1");
  assert.equal(res.code, 0, res.err);
  assert.match(res.err, /GitHub: gh not available; matched from git history/);
  assert.match(res.err, /Commits not matched to a PR \(2\)/);
  assert.match(res.err, /Lock \(#7\)/);
});

test("init --since refuses a ref that is not a commit, or not an ancestor of HEAD", () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const env = { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh };
  const bad = cli(r.root, env, "init", "--since", "nope");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--since nope is not a commit in this repo/);
  assert.equal(bad.out, "");
  assert.ok(!existsSync(join(r.root, ".vibe-sanity")), "no run folder");

  const side = cli(r.root, env, "init", "--since", "feat/lock");
  assert.equal(side.code, 1);
  assert.match(side.err, /is not an ancestor of HEAD/);
  assert.ok(!existsSync(join(r.root, ".vibe-sanity", "runs")) || readdirSync(join(r.root, ".vibe-sanity", "runs")).length === 0);
});

test("buildRelease: a branch merged as two PRs gives each PR only its own snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  git(root, "tag", "v1");
  git(root, "checkout", "-q", "-b", "deps");
  const D1 = commitFile(root, "deps1.txt", "1\n");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "deps", "-m", "Deps one");
  const M10 = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "deps");
  git(root, "merge", "-q", "main");
  const D2 = commitFile(root, "deps2.txt", "2\n");
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "deps", "-m", "Deps two");
  const M11 = git(root, "rev-parse", "HEAD");
  git(root, "remote", "add", "origin", "git@github.com:acme/app.git");
  const gh = fakeGh([
    { number: 11, title: "Deps two", headRefName: "deps", mergeCommit: { oid: M11 } },
    { number: 10, title: "Deps one", headRefName: "deps", mergeCommit: { oid: M10 } },
  ]);
  const store = newStore();
  const s1 = saveSnapshot(store, snapRun("deps", D1, [{ id: "one", text: "One", origin: "review", status: "pass", paths: ["deps1.txt"], evidence: [logEv("one.log", "1\n", D1)] }]), { "one.log": "1\n" });
  const s2 = saveSnapshot(
    store,
    // Not "one" again: the store keeps a check's evidence files only in the
    // branch's newest snapshot where it passed, which would empty s1's.
    snapRun("deps", D2, [
      { id: "two", text: "Two", origin: "review", status: "pass", paths: ["deps2.txt"], evidence: [logEv("two.log", "2\n", D2)] },
    ], { created_at: new Date(Date.now() + 1000).toISOString() }),
    { "two.log": "2\n" },
  );

  const s = await findSources(root, git(root, "rev-parse", "v1"), M11, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: gh });
  assert.deepEqual(s.runs.map((x) => [x.pr.number, x.name]), [[10, s1], [11, s2]]);
  const { run } = buildRelease(newRun({ title: "R", branch: "main", commit: M11, dirty: false }), mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, root);
  assert.deepEqual(
    run.sections.map((sec) => [sec.heading, sec.items.map((i) => [i.id, i.carried?.pr, i.carried?.run])]),
    [
      ["PR #10: Deps one", [["one", 10, s1]]],
      ["PR #11: Deps two", [["two", 11, s2]]],
    ],
  );
});

test("buildRelease does not carry a check with uncommitted changes under its paths", async () => {
  const r = githubRepo();
  const store = newStore();
  saveSnapshot(
    store,
    snapRun("feat/lock", r.L, [
      { id: "clean", text: "Clean", origin: "review", status: "pass", paths: ["src/lock.ts"], evidence: [logEv("c.log", "c\n", r.L)] },
      { id: "dirty", text: "Dirty", origin: "review", status: "pass", paths: ["README"], evidence: [logEv("d.log", "d\n", r.L)] },
    ]),
    { "c.log": "c\n", "d.log": "d\n" },
  );
  writeFileSync(join(r.root, "README"), "edited\n");
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: r.gh });
  const { run, start } = buildRelease(newRun({ title: "R", branch: "main", commit: r.head, dirty: true }), mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, r.root);
  const byId = (id: string) => allRunItems(run).find((i) => i.id === id)!;
  assert.ok(byId("clean").carried);
  assert.equal(byId("dirty").carried, undefined);
  assert.equal(byId("dirty").status, undefined);
  assert.deepEqual(start.checks.map((c) => [c.id, c.carried]), [["clean", true], ["dirty", false]]);
});

// ---- carry-over enforced wherever a run is loaded ----

/** A release run from githubRepo, with lock-route carried. */
function releaseRun() {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  savePrRuns(storeFor(r.root, { VIBE_SANITY_DATA: data }), r);
  const env = { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh };
  const init = cli(r.root, env, "init", "--since", "v1");
  assert.equal(init.code, 0, init.err);
  const dir = init.out.trim();
  const file = join(dir, "run.json");
  const read = (): Run => JSON.parse(readFileSync(file, "utf8"));
  const edit = (fn: (run: Run, items: RunItem[]) => void) => {
    const run = read();
    fn(run, allRunItems(run));
    writeFileSync(file, JSON.stringify(run, null, 2));
  };
  const check = (cmd: string, ...more: string[]) => cli(r.root, env, cmd, dir, ...more);
  return { r, env, dir, edit, check, read };
}

const refused = (res: { code: number | null; err: string }, re: RegExp) => {
  assert.notEqual(res.code, 0, "expected a refusal");
  assert.match(res.err, re);
};

test("validate lists a carried mark added to an item that was not carried; report, serve and render refuse it", () => {
  const t = releaseRun();
  assert.equal(t.check("validate").code, 0);
  t.edit((_run, items) => {
    const carried = items.find((i) => i.id === "lock-route")!.carried;
    items.find((i) => i.id === "lock-menu")!.carried = carried;
  });
  refused(t.check("validate"), /item lock-menu: carried, but it was not carried when this release run started/);
  refused(t.check("report"), /item lock-menu: carried, but/);
  refused(t.check("serve", "--no-open"), /item lock-menu: carried, but/);
  refused(t.check("render", "--no-open"), /item lock-menu: carried, but/);
  assert.ok(!existsSync(join(t.dir, "report.md")));
});

test("narrowing a carried item's paths is refused; widening is accepted", () => {
  const t = releaseRun();
  t.edit((_run, items) => { items.find((i) => i.id === "lock-route")!.paths = ["README"]; });
  refused(t.check("validate"), /item lock-route: carried, but its paths dropped saved paths: src\/lock\.ts/);
  refused(t.check("report"), /item lock-route: carried, but/);
  t.edit((_run, items) => { items.find((i) => i.id === "lock-route")!.paths = ["src/lock.ts", "README"]; });
  assert.equal(t.check("validate").code, 0);
  assert.equal(t.check("report").code, 0);
});

test("deleting a start check without retiring it is refused; retiring it with a reason is accepted", () => {
  const t = releaseRun();
  let removed: RunItem | undefined;
  t.edit((run) => {
    for (const s of run.sections) {
      const i = s.items.findIndex((it) => it.id === "lock-menu");
      if (i >= 0) removed = s.items.splice(i, 1)[0];
    }
  });
  assert.ok(removed);
  refused(t.check("validate"), /check lock-menu from .* is missing: keep it or retire it with a reason/);
  refused(t.check("report"), /check lock-menu from .* is missing/);
  t.edit((run) => { run.retired = [{ id: "lock-menu", text: removed!.text, reason: "menu was removed" }]; });
  assert.equal(t.check("validate").code, 0, t.check("validate").err);
  assert.equal(t.check("report").code, 0);
});

test("removing carried and the status from a carried item (stricter) is accepted", () => {
  const t = releaseRun();
  t.edit((_run, items) => {
    const it = items.find((i) => i.id === "lock-route")!;
    delete it.carried;
    delete it.status;
  });
  const res = t.check("validate");
  assert.equal(res.code, 0, res.err);
  assert.equal(t.check("report").code, 0);
});

test("an empty history store refuses every carried item", () => {
  const t = releaseRun();
  const empty = mkdtempSync(join(tmpdir(), "vs-empty-"));
  const run = t.read();
  const carried = allRunItems(run).filter((i) => i.carried).map((i) => i.id);
  assert.ok(carried.length > 0);
  const env = { ...t.env, VIBE_SANITY_DATA: empty };
  const res = cli(t.r.root, env, "validate", t.dir);
  for (const id of carried) refused(res, new RegExp(`item ${id}: carried, but this release run's starting checks are not in the history store`));
  refused(cli(t.r.root, env, "report", t.dir), /not in the history store/);
  refused(cli(t.r.root, env, "render", t.dir, "--no-open"), /not in the history store/);
});

test("uncommitted changes under a carried item's paths refuse it, even when the diff between commits is clean", () => {
  const t = releaseRun();
  writeFileSync(join(t.r.root, "src/lock.ts"), "edited\n");
  refused(t.check("validate"), /item lock-route: carried, but there are uncommitted changes under its paths; run it again/);
  refused(t.check("report"), /uncommitted changes under its paths/);
  git(t.r.root, "checkout", "--", "src/lock.ts");
  assert.equal(t.check("validate").code, 0);
});

test("share refuses a release run whose carried item does not hold up", () => {
  const t = releaseRun();
  t.edit((_run, items) => { items.find((i) => i.id === "lock-route")!.paths = ["README"]; });
  refused(t.check("share", "--dry-run"), /item lock-route: carried, but/);
});

test("history save refuses a release run with a forged carried mark and saves nothing", () => {
  const t = releaseRun();
  const store = storeFor(t.r.root, { VIBE_SANITY_DATA: t.env.VIBE_SANITY_DATA });
  const before = store.list().map((s) => s.name);
  t.edit((_run, items) => {
    items.find((i) => i.id === "lock-menu")!.carried = items.find((i) => i.id === "lock-route")!.carried;
  });
  refused(cli(t.r.root, t.env, "history", "save", t.dir),/item lock-menu: carried, but/);
  assert.deepEqual(store.list().map((s) => s.name), before);
});

// ---- final review fixes ----

test("a tick written into a PR run's page state never comes into a release run as a result", () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const env = { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh };
  git(r.root, "checkout", "-q", "feat/lock");
  const init = cli(r.root, env, "init");
  assert.equal(init.code, 0, init.err);
  const dir = init.out.trim();
  const run: Run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  run.sections = [{
    heading: "Core",
    items: [
      { id: "looks-right", text: "Looks right", origin: "review", status: "needs_human", note: "taste", paths: ["src/lock.ts"], evidence: [] },
      { id: "not-run", text: "Not run", origin: "review", paths: ["src/lock.ts"], evidence: [] },
    ],
  }];
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  // What an agent with a shell can write: a tick with no `seeded` mark.
  writeFileSync(join(dir, "page-state.json"), JSON.stringify({ "looks-right": { done: true }, "not-run": { done: true } }));
  assert.equal(cli(r.root, env, "report", dir).code, 0);

  git(r.root, "checkout", "-q", "main");
  const rel = cli(r.root, env, "init", "--since", "v1");
  assert.equal(rel.code, 0, rel.err);
  assert.match(rel.err, /Carried 0 of 2 checks; 2 to run again\./);
  const relDir = rel.out.trim();
  for (const it of allRunItems(JSON.parse(readFileSync(join(relDir, "run.json"), "utf8")))) {
    assert.deepEqual([it.status, it.carried, it.evidence], [undefined, undefined, []], it.id);
  }
  const report = cli(r.root, env, "report", relDir);
  assert.equal(report.code, 0, report.err);
  assert.match(report.out, /\*\*0 failed · 2 need a person · 0 passed · 0 skipped\*\*/);
  assert.doesNotMatch(report.out, /decided by a person/);
});

test("removing since from a release run does not drop its starting checks", () => {
  const t = releaseRun();
  t.edit((run) => {
    delete run.since;
    for (const s of run.sections) {
      s.items = s.items.filter((it) => it.id !== "lock-menu");
      for (const it of s.items) {
        delete it.carried;
        delete it.status;
        delete it.note;
        it.evidence = [];
      }
    }
  });
  refused(t.check("validate"), /check lock-menu from .* is missing: keep it or retire it with a reason/);
  refused(t.check("report"), /check lock-menu from .* is missing/);
});

test("init --since keeps a PR verified before the since commit but merged after it", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  git(root, "checkout", "-q", "-b", "feat");
  const F = commitFile(root, "src/f.ts", "f\n");
  git(root, "checkout", "-q", "main");
  commitFile(root, "other.txt", "o\n");
  git(root, "tag", "v1");
  git(root, "merge", "-q", "--no-ff", "feat", "-m", "Merge branch 'feat'");
  const v1Time = Date.parse(git(root, "log", "-1", "--format=%cI", "v1"));
  const before = new Date(v1Time - 3600_000).toISOString();

  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const store = storeFor(root, { VIBE_SANITY_DATA: data });
  // Verified an hour before v1 was tagged; merged after.
  saveSnapshot(store, snapRun("feat", F, [{ id: "f-works", text: "F works", origin: "review", status: "pass", paths: ["src/f.ts"], evidence: [logEv("f.log", "ok\n", F)] }], { created_at: before }), { "f.log": "ok\n" });
  // A snapshot whose commit is not in this repo still falls back to the date.
  saveSnapshot(store, snapRun("feat", "d".repeat(40), [{ id: "gone", text: "Gone", origin: "review", evidence: [] }], { created_at: new Date(v1Time - 7200_000).toISOString() }));

  const res = cli(root, { VIBE_SANITY_DATA: data }, "init", "--since", "v1");
  assert.equal(res.code, 0, res.err);
  const run: Run = JSON.parse(readFileSync(join(res.out.trim(), "run.json"), "utf8"));
  const ids = allRunItems(run).map((i) => i.id);
  assert.deepEqual(ids, ["f-works"]);
  assert.ok(allRunItems(run)[0].carried, "an unchanged pass still carries");
});

const cantBlockWrites = process.platform === "win32" || process.getuid?.() === 0 ? "chmod can't block writes here (root or Windows)" : false;

test("init --since that can't write its start leaves no run behind, and can be run again", { skip: cantBlockWrites }, () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  savePrRuns(storeFor(r.root, { VIBE_SANITY_DATA: data }), r);
  const env = { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh };
  const repoDir = join(data, "repos", git(r.root, "rev-list", "--max-parents=0", "HEAD"));
  const dir = join(r.root, ".vibe-sanity", "runs", runFolderName("main", r.head));
  chmodSync(repoDir, 0o500);
  let res;
  try {
    res = cli(r.root, env, "init", "--since", "v1");
  } finally {
    chmodSync(repoDir, 0o700);
  }
  assert.notEqual(res.code, 0);
  assert.equal(res.out, "");
  assert.ok(!existsSync(dir), "no half-made run folder");
  const again = cli(r.root, env, "init", "--since", "v1");
  assert.equal(again.code, 0, again.err);
  assert.equal(cli(r.root, env, "validate", again.out.trim()).code, 0);
});

test("findSources leaves out the run of a squash-merged PR already in the since commit when its branch name is reused", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  const store = newStore();
  const ship = (file: string) => {
    git(root, "checkout", "-q", "-B", "deps");
    const tip = commitFile(root, file, "x\n");
    const name = saveSnapshot(store, snapRun("deps", tip, [{ id: file, text: file, origin: "review", evidence: [] }]));
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--squash", "deps");
    git(root, "commit", "-q", "-m", `Update ${file}`);
    return { name, sha: git(root, "rev-parse", "HEAD") };
  };
  const first = ship("one");
  const second = ship("two");
  git(root, "remote", "add", "origin", "git@github.com:acme/app.git");
  const gh = fakeGh([{ number: 2, title: "Two", headRefName: "deps", mergeCommit: { oid: second.sha } }]);
  const s = await findSources(root, first.sha, second.sha, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: gh });
  assert.deepEqual(s.runs.map((r) => r.name), [second.name]);
});

test("findSources brings in a run it can't place when the PR has no other, and carries nothing from it", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
  git(root, "init", "-q", "-b", "main");
  commitFile(root, "README", "readme\n");
  git(root, "checkout", "-q", "-b", "feat");
  const tip = commitFile(root, "one", "x\n");
  const store = newStore();
  const item = (id: string, commit: string): RunItem => ({ id, text: id, origin: "review", status: "pass", paths: ["one"], evidence: [{ kind: "code", origin: "verifier", summary: "s", text: "t", commit }] });
  const old = saveSnapshot(store, snapRun("feat", tip, [item("a", tip)], { created_at: "2020-01-01T00:00:00.000Z" }));
  git(root, "checkout", "-q", "main");
  const since = commitFile(root, "two", "x\n");
  git(root, "merge", "-q", "--squash", "feat");
  git(root, "commit", "-q", "-m", "Feat (#3)");
  const head = git(root, "rev-parse", "HEAD");
  git(root, "branch", "-q", "-D", "feat");
  git(root, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  git(root, "gc", "-q", "--prune=now");
  git(root, "remote", "add", "origin", "git@github.com:acme/app.git");
  const env = { ...NO_HOST_ENV, VIBE_SANITY_GH: fakeGh([{ number: 3, title: "Feat", headRefName: "feat", mergeCommit: { oid: head } }]) };

  const s = await findSources(root, since, head, store, env);
  assert.deepEqual(s.runs.map((r) => r.name), [old]);
  const { run } = buildRelease(newRun({ title: "R", branch: "main", commit: head, dirty: false }), mkdtempSync(join(tmpdir(), "vs-out-")), since, s, root);
  assert.deepEqual(allRunItems(run).map((i) => [i.id, i.status, i.carried]), [["a", undefined, undefined]]);

  // With a run that surely belongs to the PR, the doubtful one is an older branch of the same name.
  const sure = saveSnapshot(store, snapRun("feat", "9".repeat(40), [item("b", head)]));
  assert.deepEqual((await findSources(root, since, head, store, env)).runs.map((r) => r.name), [sure]);
});

test("a check a person marked as a problem comes into a release run to run again", async () => {
  const problem = { problem: true, note: "Wrong total" };
  const cases: { name: string; first: object; second?: object; secondStatus?: "pass"; carried: boolean }[] = [
    { name: "marked in the run it passed in", first: problem, carried: false },
    { name: "marked in a later run that had no result for it", first: {}, second: problem, carried: false },
    { name: "passed again in a later run", first: problem, second: {}, secondStatus: "pass", carried: true },
    { name: "only the page's copy of an older fail", first: { problem: true, seeded: true }, carried: true },
  ];
  for (const c of cases) {
    const root = mkdtempSync(join(tmpdir(), "vs-rel-"));
    git(root, "init", "-q", "-b", "main");
    const since = commitFile(root, "README", "readme\n");
    git(root, "checkout", "-q", "-b", "feat");
    const store = newStore();
    const save = (file: string, status: "pass" | undefined, state: object, day: number) => {
      const commit = commitFile(root, file, "x\n");
      const evidence: Evidence[] = status ? [{ kind: "code", origin: "verifier", summary: "s", text: "t", commit }] : [];
      const run = snapRun("feat", commit, [{ id: "total", text: "Total", origin: "review", ...(status ? { status } : {}), paths: ["one"], evidence }], { created_at: `2026-12-0${day}T00:00:00.000Z` });
      const dir = mkdtempSync(join(tmpdir(), "vs-snap-"));
      writeFileSync(join(dir, "run.json"), JSON.stringify(run));
      writeFileSync(join(dir, "page-state.json"), JSON.stringify({ total: state }));
      store.save(dir);
    };
    save("one", "pass", c.first, 1);
    if (c.second) save("two", c.secondStatus, c.second, 2);
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--no-ff", "feat");
    const head = git(root, "rev-parse", "HEAD");
    const sources = await findSources(root, since, head, store, NO_HOST_ENV);
    const { run, start } = buildRelease(newRun({ title: "R", branch: "main", commit: head, dirty: false }), mkdtempSync(join(tmpdir(), "vs-out-")), since, sources, root);
    const [it] = allRunItems(run);
    assert.deepEqual([it.id, it.status, it.carried !== undefined, start.checks[0].carried], ["total", c.carried ? "pass" : undefined, c.carried, c.carried], c.name);

    // One carried before this rule, or marked after the release run began, is refused.
    if (c.name === cases[0].name) {
      const [saved] = allRunItems(sources.runs[0].run);
      const name = runFolderName("main", head);
      store.writeStart(name, { ...start, checks: [{ ...start.checks[0], carried: true }] });
      const carried = { ...saved, carried: { run: sources.runs[0].name, branch: "feat", commit: saved.evidence[0].commit } };
      const problems = checkCarried({ ...run, sections: [{ heading: "feat", items: [carried] }] }, name, root, store);
      assert.equal(problems.length, 1);
      assert.match(problems[0], /a person marked it as a problem/);
    }
  }
});

test("init --since <ref> --master has both release sections and master sections", () => {
  const r = githubRepo();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const store = storeFor(r.root, { VIBE_SANITY_DATA: data });
  savePrRuns(store, r);
  const master = {
    schema_version: 1, app: "demo", repos: [{ name: "demo" }],
    areas: [{ heading: "Core", items: [{ id: "lock-route", text: "Master lock", added: { on: "2026-01-01", from: "bootstrap" } }] }],
  };
  const file = join(mkdtempSync(join(tmpdir(), "vs-m-")), "m.json");
  writeFileSync(file, JSON.stringify(master));
  const res = cli(r.root, { VIBE_SANITY_DATA: data, VIBE_SANITY_GH: r.gh, VIBE_SANITY_CONFIG: mkdtempSync(join(tmpdir(), "vs-c-")) }, "init", "--since", "v1", "--master", file);
  assert.equal(res.code, 0, res.err);
  assert.match(res.err, /Master checklist: 1 items/);
  const run = JSON.parse(readFileSync(join(res.out.trim(), "run.json"), "utf8"));
  const headings: string[] = run.sections.map((s: { heading: string }) => s.heading);
  assert.ok(headings.length > 1 && headings[headings.length - 1] === "Master: Core");
  assert.ok(headings.slice(0, -1).every((h) => !h.startsWith("Master")));
  // The master id collided with a release item: renamed in the run, original kept.
  const ids = allRunItems(run).map((i) => i.id);
  assert.ok(ids.includes("lock-route-master"));
  assert.deepEqual(run.master.ids, ["lock-route"]);
  const start = storeFor(r.root, { VIBE_SANITY_DATA: data }).readMasterStart(runFolderName("main", r.head));
  assert.deepEqual(start?.items[0].id, "lock-route-master");
  assert.equal(start?.items[0].master_id, "lock-route");
});

// ---- master items ----

const masterMeta = (ids: string[]): Run["master"] => ({ path: "/m.md", sha256: "ab", app: "App", ids, repo: "app", repos: { app: {} } });

/** Builds a release run over githubRepo from the runs saved for feat/lock and feat/menu. */
async function releaseOf(r: ReturnType<typeof githubRepo>, store: HistoryStore) {
  const s = await findSources(r.root, git(r.root, "rev-parse", "v1"), r.head, store, { ...NO_HOST_ENV, VIBE_SANITY_GH: r.gh });
  const base = newRun({ title: "Release", branch: "main", commit: r.head, dirty: false });
  return buildRelease(base, mkdtempSync(join(tmpdir(), "vs-out-")), "v1", s, r.root);
}

test("master items in saved runs are not collected", async () => {
  const r = githubRepo();
  const store = newStore();
  const log = "ok\n";
  saveSnapshot(
    store,
    snapRun(
      "feat/lock",
      r.L,
      [
        { id: "lock-route", text: "Lock route", origin: "review", evidence: [] },
        { id: "login", text: "Master login", origin: "master", status: "pass", paths: ["README"], evidence: [logEv("m.log", log, r.L)] },
      ],
      { master: masterMeta(["login"]) },
    ),
    { "m.log": log },
  );
  saveSnapshot(store, snapRun("feat/menu", r.M, [{ id: "signup", text: "Master signup", origin: "master", evidence: [] }], { master: masterMeta(["signup"]) }));
  const { run, start } = await releaseOf(r, store);
  assert.deepEqual(allRunItems(run).map((i) => i.id), ["lock-route"]);
  assert.deepEqual(start.checks.map((c) => c.id), ["lock-route"]);
  assert.deepEqual(run.sections.map((x) => x.heading), ["PR #7: Lock"], "no empty section for a PR with only master items");
});

test("a PR check merged into a master item is collected back without a status", async () => {
  const r = githubRepo();
  const store = newStore();
  const log = "ok\n";
  // An older run passed the check; the newer one merged it into a master item.
  saveSnapshot(
    store,
    snapRun("feat/lock", r.L, [{ id: "lock-login", text: "Old wording", origin: "review", status: "pass", paths: ["README"], evidence: [logEv("o.log", log, r.L)] }], {
      created_at: "2999-01-01T00:00:00.000Z",
    }),
    { "o.log": log },
  );
  // On a newer commit, so it is the newer snapshot.
  saveSnapshot(
    store,
    snapRun("feat/lock", r.S7, [{ id: "login", text: "Master login", origin: "master", evidence: [] }], {
      created_at: "2999-01-02T00:00:00.000Z",
      master: masterMeta(["login"]),
      retired: [
        { id: "lock-login", text: "Lock then log in", reason: "merged", merged_into: "login", steps: ["Log in"], surface: "ui", risk: "high", paths: ["README"] },
        { id: "not-master", text: "Merged elsewhere", reason: "duplicate", merged_into: "lock-route" },
        { id: "gone", text: "Removed", reason: "feature removed" },
      ],
    }),
  );
  const { run, start } = await releaseOf(r, store);
  assert.deepEqual(allRunItems(run), [
    { id: "lock-login", text: "Lock then log in", steps: ["Log in"], origin: "review", surface: "ui", risk: "high", paths: ["README"], evidence: [] },
  ]);
  assert.deepEqual(start.checks.map((c) => [c.id, c.saved_id, c.text, c.carried]), [["lock-login", "lock-login", "Lock then log in", false]]);
});

test("a check merged into a master item renamed by an id collision is collected back", async () => {
  const r = githubRepo();
  const store = newStore();
  const log = "ok\n";
  saveSnapshot(
    store,
    snapRun("feat/lock", r.L, [{ id: "lock-login", text: "Lock then log in", origin: "review", status: "pass", paths: ["README"], evidence: [logEv("o.log", log, r.L)] }], {
      created_at: "2999-01-01T00:00:00.000Z",
    }),
    { "o.log": log },
  );
  // The master file's id "login" was taken, so the run's master item is "login-master".
  saveSnapshot(
    store,
    snapRun("feat/lock", r.S7, [{ id: "login-master", text: "Master login", origin: "master", evidence: [] }], {
      created_at: "2999-01-02T00:00:00.000Z",
      master: masterMeta(["login"]),
      retired: [{ id: "lock-login", text: "Lock then log in", reason: "merged", merged_into: "login-master" }],
    }),
  );
  const { run, start } = await releaseOf(r, store);
  assert.deepEqual(allRunItems(run), [{ id: "lock-login", text: "Lock then log in", origin: "review", evidence: [] }]);
  assert.deepEqual(start.checks.map((c) => [c.id, c.carried]), [["lock-login", false]]);
});
