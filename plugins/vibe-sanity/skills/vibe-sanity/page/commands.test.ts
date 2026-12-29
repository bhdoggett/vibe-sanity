import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverKey } from "./checklist.ts";

const CLI = new URL("./cli.ts", import.meta.url).pathname;

function sh(cwd: string, cmd: string, ...args: string[]) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

// No test may write to the real history store: every call gets a temp one.
const DATA = mkdtempSync(join(tmpdir(), "vs-data-"));

function cli(cwd: string, env: Record<string, string>, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, VIBE_SANITY_DATA: DATA, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with one commit, and a run started on it with three items. */
function setup() {
  const repo = mkdtempSync(join(tmpdir(), "vs-repo-"));
  sh(repo, "git", "init", "-q", "-b", "feature/lock");
  sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  sh(repo, "git", "add", "app.txt");
  sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "app");
  const init = cli(repo, {}, "init", "--title", "Lock toggle");
  assert.equal(init.code, 0, init.err);
  const dir = init.out.trim();
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  run.sections = [{
    heading: "Core",
    items: [
      { id: "lock-route", text: "Lock route returns 200 and persists locked: false", origin: "review", surface: "api", evidence: [] },
      { id: "lock-toggle", text: "Lock toggle turns off and stays off after reload", origin: "review", surface: "ui", evidence: [] },
      { id: "unit-tests", text: "Lock reducer handles unlock", origin: "review", evidence: [] },
    ],
  }];
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  return { repo, dir };
}

const readRun = (dir: string) => JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));

test("init makes a run folder named for the branch and commit, ignored by git", () => {
  const { repo, dir } = setup();
  const sha = sh(repo, "git", "rev-parse", "--short=7", "HEAD");
  assert.equal(realpathSync(dir), realpathSync(join(repo, ".vibe-sanity/runs", `feature-lock-${sha}`)));
  assert.equal(readFileSync(join(repo, ".vibe-sanity/.gitignore"), "utf8"), "*\n");
  assert.equal(sh(repo, "git", "status", "--porcelain"), "");
  const run = readRun(dir);
  assert.equal(run.schema_version, 1);
  assert.equal(run.branch, "feature/lock");
  assert.equal(run.dirty, false);
});

test("set refuses a pass with no evidence; run and attach add evidence that makes it valid", () => {
  const { repo, dir } = setup();
  const refused = cli(repo, {}, "set", dir, "lock-route", "pass");
  assert.equal(refused.code, 1);
  assert.match(refused.err, /item lock-route: pass needs evidence/);
  assert.equal(readRun(dir).sections[0].items[0].status, undefined);

  const ran = cli(repo, {}, "run", dir, "--item", "lock-route", "--", process.execPath, "-e",
    "console.log('POST /lock 200 {\"locked\":false}'); console.log('Authorization: Bearer abcdefghijklmnop')");
  assert.equal(ran.code, 0, ran.err);
  const e = readRun(dir).sections[0].items[0].evidence[0];
  assert.equal(e.kind, "command");
  assert.equal(e.exit_code, 0);
  assert.match(e.text, /POST \/lock 200/);
  assert.doesNotMatch(e.text, /abcdefghijklmnop/, "output is redacted");
  assert.doesNotMatch(readFileSync(join(dir, e.path), "utf8"), /abcdefghijklmnop/, "the log file too");
  assert.equal(cli(repo, {}, "set", dir, "lock-route", "pass", "--note", "read back locked:false").code, 0);

  // A ui item needs a recording to pass.
  writeFileSync(join(repo, "toggle.gif"), "GIF89a");
  assert.equal(cli(repo, {}, "attach", dir, "--item", "lock-toggle", "--kind", "screenshot", "--summary", "x", "--path", join(repo, "toggle.gif")).code, 1);
  assert.equal(cli(repo, {}, "attach", dir, "--item", "lock-toggle", "--kind", "recording", "--summary", "toggled, reloaded", "--path", join(repo, "toggle.gif")).code, 0);
  const rec = readRun(dir).sections[0].items[1].evidence[0];
  assert.equal(rec.path, "evidence/toggle.gif", "the file is copied into the run");
  assert.equal(cli(repo, {}, "set", dir, "lock-toggle", "pass").code, 0);
  // unit-tests has no status yet: not run is allowed, and the report says so.
  assert.equal(cli(repo, {}, "validate", dir).code, 0);
});

test("a failing command keeps its exit code, and covered needs test evidence", () => {
  const { repo, dir } = setup();
  const r = cli(repo, {}, "run", dir, "--item", "unit-tests", "--kind", "test", "--", process.execPath, "-e", "console.error('1 failing'); process.exit(3)");
  assert.equal(r.code, 3);
  const e = readRun(dir).sections[0].items[2].evidence[0];
  assert.equal(e.exit_code, 3);
  assert.match(e.text, /--- stderr ---\n1 failing/);
  assert.equal(cli(repo, {}, "set", dir, "unit-tests", "covered").code, 0);
});

test("import brings in runner results: recordings copied and hashed, statuses set", () => {
  const { repo, dir } = setup();
  const rec = mkdtempSync(join(tmpdir(), "vs-rec-"));
  writeFileSync(join(rec, "toggle.gif"), "GIF89a");
  writeFileSync(join(rec, "toggle.mp4"), "mp4");
  writeFileSync(join(rec, "results.json"), JSON.stringify([
    { match: "lock toggle turns off", status: "pass", note: "toggled", evidence: " 1. click Lock", gif: "toggle.gif", video: "toggle.mp4" },
    { match: "nothing like this", status: "pass", note: "" },
  ]));
  const r = cli(repo, {}, "import", dir, join(rec, "results.json"));
  assert.equal(r.code, 1, "an unmatched entry is reported");
  assert.match(r.err, /"nothing like this" matched 0 items/);
  const it = readRun(dir).sections[0].items[1];
  assert.equal(it.status, "pass");
  assert.deepEqual(it.evidence.map((e: { kind: string; origin: string }) => `${e.kind}/${e.origin}`), ["recording/runner", "recording/runner", "log/runner"]);
  assert.ok(existsSync(join(dir, "evidence/toggle.mp4")));
});

test("report and serve refuse a run whose evidence file changed after it was recorded", () => {
  const { repo, dir } = setup();
  writeFileSync(join(repo, "shot.png"), "png");
  cli(repo, {}, "attach", dir, "--item", "lock-route", "--kind", "screenshot", "--summary", "s", "--path", join(repo, "shot.png"));
  cli(repo, {}, "set", dir, "lock-route", "fail", "--note", "500 on unlock");
  assert.equal(cli(repo, {}, "report", dir).code, 0);
  writeFileSync(join(dir, "evidence/shot.png"), "edited");
  const rep = cli(repo, {}, "report", dir);
  assert.equal(rep.code, 1);
  assert.match(rep.err, /changed after it was recorded/);
  const serve = cli(repo, {}, "serve", dir, "--no-open");
  assert.equal(serve.code, 1);
  assert.match(serve.err, /not valid/);
});

test("report marks evidence taken on an older commit or with uncommitted changes", () => {
  const { repo, dir } = setup();
  writeFileSync(join(repo, "app.txt"), "v2\n"); // dirty
  cli(repo, {}, "run", dir, "--item", "lock-route", "--", process.execPath, "-e", "console.log('ok')");
  cli(repo, {}, "set", dir, "lock-route", "pass");
  sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "fix");
  const md = cli(repo, {}, "report", dir).out;
  assert.match(md, /checked on [0-9a-f]{7}, uncommitted changes/);
  assert.match(md, /HEAD is now `[0-9a-f]{7}`/);
  assert.ok(existsSync(join(dir, "report.md")));
});

// ---------- share, against a fake gh ----------

/** A fake gh: answers from a JSON state file and logs every call. */
function fakeGh(state: object): { bin: string; stateFile: string; calls: () => string[][] } {
  const d = mkdtempSync(join(tmpdir(), "vs-gh-"));
  const stateFile = join(d, "state.json");
  const log = join(d, "calls.jsonl");
  writeFileSync(stateFile, JSON.stringify({ comments: [], nextId: 1, refs: {}, ...state }));
  const script = join(d, "gh.mjs");
  writeFileSync(script, `
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
const input = () => { const i = args.indexOf("--input"); const f = args[i + 1]; return JSON.parse(f === "-" ? readFileSync(0, "utf8") : readFileSync(f, "utf8")); };
const out = (v) => process.stdout.write(JSON.stringify(v));
const path = args.find((a) => a.startsWith("repos/")) ?? "";
if (args[0] === "pr") out(st.pr);
else if (args[0] === "repo") out(st.repo);
else if (args[1] === "user") process.stdout.write("me\\n");
else if (args.includes("--paginate")) out([st.comments]);
else if (args.includes("PATCH") && path.includes("/issues/comments/")) {
  const c = st.comments.find((c) => String(c.id) === path.split("/").pop()); c.body = input().body; save(); out(c);
} else if (path.endsWith("/comments")) { const c = { id: st.nextId++, body: input().body, user: { login: "me" } }; st.comments.push(c); save(); out(c); }
else if (path.includes("/git/ref/heads/")) { const r = st.refs.evidence; if (!r) { process.stderr.write("Not Found"); process.exit(1); } out({ object: { sha: r } }); }
else if (path.endsWith("/git/blobs")) out({ sha: "blob" + Math.random() });
else if (path.includes("/git/commits/")) out({ tree: { sha: "tree0" } });
else if (path.endsWith("/git/trees")) out({ sha: "tree1" });
else if (path.endsWith("/git/commits")) out({ sha: "c0ffee" });
else if (path.includes("/git/refs")) { st.refs.evidence = "c0ffee"; save(); out({}); }
else { process.stderr.write("fake gh: unknown " + args.join(" ")); process.exit(1); }
`);
  const bin = join(d, "gh");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return {
    bin,
    stateFile,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

function sharedRun() {
  const s = setup();
  writeFileSync(join(s.repo, "toggle.gif"), "GIF89a");
  cli(s.repo, {}, "attach", s.dir, "--item", "lock-toggle", "--kind", "recording", "--summary", "toggled", "--path", join(s.repo, "toggle.gif"));
  cli(s.repo, {}, "set", s.dir, "lock-toggle", "pass");
  return s;
}

const PR = { number: 7, url: "https://github.com/o/r/pull/7", isCrossRepository: false };

test("share twice leaves one updated comment, and leaves the branch and working tree alone", () => {
  const { repo, dir } = sharedRun();
  const gh = fakeGh({ pr: PR, repo: { nameWithOwner: "o/r", visibility: "PRIVATE" } });
  const before = [sh(repo, "git", "rev-parse", "--abbrev-ref", "HEAD"), sh(repo, "git", "status", "--porcelain")];
  const first = cli(repo, { VIBE_SANITY_GH: gh.bin }, "share", dir);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /Posted the report/);
  cli(repo, {}, "set", dir, "lock-route", "blocked", "--note", "no db");
  const second = cli(repo, { VIBE_SANITY_GH: gh.bin }, "share", dir);
  assert.match(second.out, /Updated the report/);
  const st = JSON.parse(readFileSync(gh.stateFile, "utf8"));
  assert.equal(st.comments.length, 1);
  assert.match(st.comments[0].body, /^<!-- vibe-sanity:report -->/);
  assert.match(st.comments[0].body, /2 need a person/, "blocked, and one not run");
  assert.match(st.comments[0].body, /1 evidence file \(recordings, screenshots\) stayed local/);
  assert.equal(gh.calls().some((c) => c.join(" ").includes("git/blobs")), false, "nothing uploaded without the flag");
  assert.deepEqual([sh(repo, "git", "rev-parse", "--abbrev-ref", "HEAD"), sh(repo, "git", "status", "--porcelain")], before);
});

test("share uploads evidence only when asked, never from a fork, and from a public repo only with --public", () => {
  const { repo, dir } = sharedRun();
  const uploads = (gh: ReturnType<typeof fakeGh>) => gh.calls().filter((c) => c.join(" ").includes("git/blobs")).length;

  const fork = fakeGh({ pr: { ...PR, isCrossRepository: true }, repo: { nameWithOwner: "o/r", visibility: "PRIVATE" } });
  cli(repo, { VIBE_SANITY_GH: fork.bin }, "share", dir, "--upload-evidence");
  assert.equal(uploads(fork), 0);
  assert.match(JSON.parse(readFileSync(fork.stateFile, "utf8")).comments[0].body, /comes from a fork/);

  const pub = fakeGh({ pr: PR, repo: { nameWithOwner: "o/r", visibility: "PUBLIC" } });
  cli(repo, { VIBE_SANITY_GH: pub.bin }, "share", dir, "--upload-evidence");
  assert.equal(uploads(pub), 0);
  assert.match(JSON.parse(readFileSync(pub.stateFile, "utf8")).comments[0].body, /the repo is public/);

  const ok = fakeGh({ pr: PR, repo: { nameWithOwner: "o/r", visibility: "PUBLIC" } });
  const r = cli(repo, { VIBE_SANITY_GH: ok.bin }, "share", dir, "--upload-evidence", "--public");
  assert.equal(r.code, 0, r.err);
  assert.equal(uploads(ok), 1);
  assert.match(JSON.parse(readFileSync(ok.stateFile, "utf8")).comments[0].body, /\(https:\/\/github\.com\/o\/r\/blob\/c0ffee\/.+\/evidence\/toggle\.gif\?raw=true\)/);
});

test("share --dry-run posts nothing", () => {
  const { repo, dir } = sharedRun();
  const gh = fakeGh({ pr: PR, repo: { nameWithOwner: "o/r", visibility: "PRIVATE" } });
  const r = cli(repo, { VIBE_SANITY_GH: gh.bin }, "share", dir, "--dry-run");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^<!-- vibe-sanity:report -->/);
  assert.equal(JSON.parse(readFileSync(gh.stateFile, "utf8")).comments.length, 0);
});

test("add puts a found-while-verifying item in a section, and never a plain review item", () => {
  const { repo, dir } = setup();
  const ok = cli(repo, {}, "add", dir, "--section", "core", "--id", "bad-json", "--surface", "api", "--text", "Invalid JSON returns 400");
  assert.equal(ok.code, 0, ok.err);
  const items = readRun(dir).sections[0].items;
  assert.deepEqual(items.at(-1), { id: "bad-json", text: "Invalid JSON returns 400", origin: "found-while-verifying", surface: "api", evidence: [] });
  assert.equal(cli(repo, {}, "add", dir, "--section", "Core", "--id", "bad-json", "--text", "again").code, 1, "ids stay unique");
  assert.equal(cli(repo, {}, "add", dir, "--section", "Core", "--id", "x", "--text", "x", "--origin", "review").code, 1);
  assert.equal(cli(repo, {}, "add", dir, "--section", "New", "--id", "y", "--text", "y").code, 0);
  assert.equal(readRun(dir).sections[1].heading, "New");
});

test("cli with no command prints the help", () => {
  const r = cli(tmpdir(), {});
  assert.equal(r.code, 2);
  assert.match(r.err, /node cli\.ts add +<run> --section/);
  assert.match(r.err, /kinds: http, recording/);
});

const cantBlockWrites = process.platform === "win32" || process.getuid?.() === 0 ? "chmod can't block writes here (root or Windows)" : false;

test("report saves the run to history and history list shows it", () => {
  const { repo, dir } = setup();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  assert.match(cli(repo, { VIBE_SANITY_DATA: data }, "history", "list").out, /No saved runs for this repo\./);
  assert.equal(cli(repo, { VIBE_SANITY_DATA: data }, "report", dir).code, 0);
  const sha = sh(repo, "git", "rev-parse", "--short=7", "HEAD");
  const list = cli(repo, { VIBE_SANITY_DATA: data }, "history", "list");
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, new RegExp(`feature-lock-${sha}\\s+feature/lock\\s+${sha}\\s+Lock toggle`));
});

test("history save copies the run into the store", () => {
  const { repo, dir } = setup();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const r = cli(repo, { VIBE_SANITY_DATA: data }, "history", "save", dir);
  assert.equal(r.code, 0, r.err);
  const [id] = readdirSync(join(data, "repos"));
  const name = readdirSync(join(data, "repos", id, "runs"))[0];
  assert.ok(existsSync(join(data, "repos", id, "runs", name, "run.json")));
});

test("a store that can't be written warns but never fails report", { skip: cantBlockWrites }, () => {
  const { repo, dir } = setup();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  chmodSync(data, 0o500);
  try {
    const r = cli(repo, { VIBE_SANITY_DATA: data }, "report", dir);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(dir, "report.md")));
    assert.match(r.err, /not saved to history/);
  } finally {
    chmodSync(data, 0o700);
  }
});

// ---- final review fixes ----

test("serve's Done does not save a run edited invalid after it was loaded, and says why", async () => {
  const { repo, dir } = setup();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const child = spawn(process.execPath, [CLI, "serve", dir, "--no-open"], {
    cwd: repo,
    env: { ...process.env, VIBE_SANITY_DATA: data },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const url = await new Promise<string>((resolve, reject) => {
    const t = setInterval(() => {
      const m = out.match(/at (http:\/\/127\.0\.0\.1:\d+\/)/);
      if (m) {
        clearInterval(t);
        resolve(m[1]);
      }
    }, 20);
    child.on("exit", () => reject(new Error(`serve exited: ${err}`)));
  });
  // After serve loaded it: a pass with no evidence.
  const run = readRun(dir);
  run.sections[0].items[0].status = "pass";
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  const kill = setTimeout(() => child.kill(), 20_000);
  try {
    const res = await fetch(new URL("finish", url), { method: "POST", headers: { origin: url.replace(/\/$/, "") } });
    assert.equal(res.status, 204);
    assert.equal(await exited, 0, err);
  } finally {
    clearTimeout(kill);
    child.kill();
  }
  assert.match(err, /Note: run not saved to history: .*run\.json is not valid \(1 problem\):\n\s+- item lock-route: pass needs evidence/);
  assert.ok(!existsSync(join(data, "repos")) || readdirSync(join(data, "repos")).every((id) => !existsSync(join(data, "repos", id, "runs"))));
});

// ---- serve reads the current run.json ----

/** Starts `serve` on a run in a child process; resolves once it prints its URL. */
async function startServe(repo: string, dir: string, ...extra: string[]) {
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const child = spawn(process.execPath, [CLI, "serve", dir, "--no-open", ...extra], {
    cwd: repo,
    env: { ...process.env, VIBE_SANITY_DATA: data },
  });
  const io = { out: "", err: "" };
  child.stdout.on("data", (d) => (io.out += d));
  child.stderr.on("data", (d) => (io.err += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  const url = await new Promise<string>((resolve, reject) => {
    const t = setInterval(() => {
      const m = io.out.match(/at (http:\/\/127\.0\.0\.1:\d+\/)/);
      if (m) {
        clearInterval(t);
        resolve(m[1]);
      }
    }, 20);
    child.on("exit", () => {
      clearInterval(t);
      reject(new Error(`serve exited: ${io.err}`));
    });
  });
  const origin = url.replace(/\/$/, "");
  const put = (state: unknown) =>
    fetch(new URL("state", url), { method: "PUT", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(state) });
  const finish = () => fetch(new URL("finish", url), { method: "POST", headers: { origin } });
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  return { child, io, url, exited, put, finish, stop };
}

test("serve writes each report from the current run.json, and the page shows items added while serving", async () => {
  const { repo, dir } = setup();
  const s = await startServe(repo, dir, "--port", "0");
  try {
    // Verify round 2, while the page is open: an item added, a status set.
    const run = readRun(dir);
    run.sections[0].items[2].status = "skip";
    run.sections[0].items[2].note = "not this round";
    run.sections[0].items.push({ id: "late", text: "Late item added in round 2", origin: "found-while-verifying", status: "needs_human", note: "needs eyes", evidence: [] });
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));

    assert.equal((await s.put({})).status, 204);
    const report = readFileSync(join(dir, "report.md"), "utf8");
    assert.match(report, /Late item added in round 2/);
    assert.match(report, /\*\*0 failed · 3 need a person · 0 passed · 1 skipped\*\*/);

    const page = await (await fetch(s.url)).text();
    assert.match(page, /Late item added in round 2/);

    assert.equal((await s.finish()).status, 204);
    assert.equal(await s.exited, 0, s.io.err);
  } finally {
    s.stop();
  }
  assert.match(s.io.out, /Done: 0 failed, 3 need a person, 0 passed, 1 skipped\. Report:/);
  assert.match(readFileSync(join(dir, "report.md"), "utf8"), /Late item added in round 2/);
});

test("serve keeps the last valid run while run.json is mid-edit, and says so once", async () => {
  const { repo, dir } = setup();
  const s = await startServe(repo, dir, "--port", "0");
  try {
    writeFileSync(join(dir, "run.json"), "{ half written");
    assert.equal((await s.put({ "0.0": { done: true } })).status, 204);
    assert.equal((await s.put({ "0.0": { done: true, note: "ok" } })).status, 204);
    const report = readFileSync(join(dir, "report.md"), "utf8");
    assert.match(report, /\*\*0 failed · 2 need a person · 1 passed · 0 skipped\*\*/);
    assert.match(report, /Lock route returns 200/);
    // The page still loads, from the last valid run.
    assert.match(await (await fetch(s.url)).text(), /Lock route returns 200/);
    assert.equal((await s.finish()).status, 204);
    assert.equal(await s.exited, 0, s.io.err);
  } finally {
    s.stop();
  }
  const notes = s.io.err.match(/Note: run\.json is not valid right now; the report uses the last valid version: [^\n]+/g) ?? [];
  assert.equal(notes.length, 1, s.io.err);
  assert.match(notes[0], /is not valid JSON/);
  assert.match(s.io.out, /Done: 0 failed, 2 need a person, 1 passed, 0 skipped\./);
});

test("serveSummary counts carried checks as passed and names them", async () => {
  const { serveSummary } = await import("./commands.ts");
  const counts = { failed: 1, needs_person: 2, passed: 3, skipped: 0, carried: 4, not_covered: 0, total: 10, person_checked: 0 };
  assert.equal(serveSummary("done", counts, "/r/report.md"), "Done: 1 failed, 2 need a person, 7 passed (4 carried over), 0 skipped. Report: /r/report.md");
  const { carried: _, ...plain } = counts;
  assert.equal(serveSummary("timeout", plain, "/r/report.md"), "Timed out: 1 failed, 2 need a person, 3 passed, 0 skipped. Report: /r/report.md");
  assert.equal(
    serveSummary("done", { ...plain, after_release: 2 }, "/r/report.md"),
    "Done: 1 failed, 2 need a person, 3 passed, 0 skipped · 2 after release. Report: /r/report.md",
  );
});

test("set takes after_release with a note, and refuses it without one", () => {
  const { repo, dir } = setup();
  const bare = cli(repo, {}, "set", dir, "unit-tests", "after_release");
  assert.equal(bare.code, 1);
  assert.match(bare.err, /after_release needs a note saying why/);
  const r = cli(repo, {}, "set", dir, "unit-tests", "after_release", "--note", "reads the live latest.json");
  assert.equal(r.code, 0, r.err);
  assert.equal(readRun(dir).sections[0].items[2].status, "after_release");
});

// ---- one server per run ----

test("serve writes serving.json; a second serve of the run says Already serving and exits 0", async () => {
  const { repo, dir } = setup();
  const s = await startServe(repo, dir, "--port", "0");
  try {
    const info = JSON.parse(readFileSync(join(dir, "serving.json"), "utf8"));
    assert.deepEqual(Object.keys(info).sort(), ["pid", "started_at", "url"]);
    assert.equal(info.pid, s.child.pid);
    assert.equal(info.url, s.url);
    const second = cli(repo, {}, "serve", dir, "--no-open", "--port", "0");
    assert.equal(second.code, 0, second.err);
    assert.equal(second.out.trim(), `Already serving Lock toggle at ${s.url}`);
    assert.equal((await s.finish()).status, 204);
    assert.equal(await s.exited, 0, s.io.err);
  } finally {
    s.stop();
  }
  assert.ok(!existsSync(join(dir, "serving.json")), "removed when serve ends");
});

test("a stale serving.json is ignored, and SIGTERM removes it", async () => {
  const { repo, dir } = setup();
  // This process is alive, but nothing answers at that URL.
  writeFileSync(join(dir, "serving.json"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1/", started_at: "2026-01-01T00:00:00.000Z" }));
  const s = await startServe(repo, dir, "--port", "0");
  try {
    assert.equal(JSON.parse(readFileSync(join(dir, "serving.json"), "utf8")).pid, s.child.pid);
    s.child.kill("SIGTERM");
    await s.exited;
  } finally {
    s.stop();
  }
  assert.ok(!existsSync(join(dir, "serving.json")), "removed on SIGTERM");
});

test("render of a markdown checklist keys the page by the file's absolute path", () => {
  const folder = mkdtempSync(join(tmpdir(), "vs-md-"));
  writeFileSync(join(folder, "list.md"), "# Same title\n\n## One\n- a test\n");
  const r = cli(folder, {}, "render", "list.md", "--no-open");
  assert.equal(r.code, 0, r.err);
  const html = readFileSync(join(folder, "list.html"), "utf8");
  const key = html.match(/const KEY = 'vibe-sanity:' \+ "([^"]*)";/)![1];
  assert.ok([join(realpathSync(folder), "list.md"), join(folder, "list.md")].includes(key), key);
});

test("report and render name the repo: the folder name when there is no origin", () => {
  const { repo, dir } = setup();
  const name = repo.split("/").pop()!;
  const r = cli(repo, {}, "report", dir);
  assert.equal(r.code, 0, r.err);
  assert.ok(readFileSync(join(dir, "report.md"), "utf8").includes(`(branch \`feature/lock\`) in ${name}.`));
  assert.equal(cli(repo, {}, "render", dir, "--no-open").code, 0);
  const html = readFileSync(join(dir, "page.html"), "utf8");
  const SEP = '<span aria-hidden="true"> / </span>';
  assert.ok(html.includes(`<title>Lock toggle · ${name}</title>`));
  assert.match(html, new RegExp(`<p class="meta">${name}${SEP}branch feature/lock${SEP}[0-9a-f]{7}${SEP}\\d{4}-\\d{2}-\\d{2}</p>`));
});

test("serve migrates positional page-state.json to item ids, and ticks follow their item", async () => {
  const { repo, dir } = setup();
  writeFileSync(join(dir, "page-state.json"), JSON.stringify({ "0.1": { done: true, note: "toggle ok" } }));
  const s = await startServe(repo, dir, "--port", "0");
  try {
    // Written back on the first save, which serve makes on start.
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8")), { "lock-toggle": { done: true, note: "toggle ok" } });
    assert.deepEqual(await (await fetch(new URL("state", s.url))).json(), { "lock-toggle": { done: true, note: "toggle ok" } });
    // An item inserted before it: the tick stays on lock-toggle.
    const run = readRun(dir);
    run.sections[0].items.unshift({ id: "first", text: "A new first check", origin: "found-while-verifying", evidence: [] });
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
    assert.equal((await s.put({ "lock-toggle": { done: true, note: "toggle ok" } })).status, 204);
    assert.match(readFileSync(join(dir, "report.md"), "utf8"), /### Passed \(1\)\n\n- Lock toggle turns off/);
    assert.equal((await s.finish()).status, 204);
    assert.equal(await s.exited, 0, s.io.err);
  } finally {
    s.stop();
  }
  assert.match(s.io.out, /Done: 0 failed, 3 need a person, 1 passed, 0 skipped\./);
});

// ---- review fixes: one server per run, server identity ----

test("two serves of the same run started together: one serves, the other says Already serving", async () => {
  const { repo, dir } = setup();
  const data = mkdtempSync(join(tmpdir(), "vs-data-"));
  const start = () => {
    const child = spawn(process.execPath, [CLI, "serve", dir, "--no-open"], { cwd: repo, env: { ...process.env, VIBE_SANITY_DATA: data } });
    const io = { out: "", err: "" };
    child.stdout.on("data", (d) => (io.out += d));
    child.stderr.on("data", (d) => (io.err += d));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    return { child, io, exited };
  };
  const a = start();
  const b = start();
  try {
    // The loser exits by itself; the winner keeps serving.
    const first = await Promise.race([
      a.exited.then(() => a),
      b.exited.then(() => b),
      new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`both still serving: ${a.io.out} | ${b.io.out}`)), 20_000)),
    ]);
    const winner = first === a ? b : a;
    assert.equal(await first.exited, 0, first.io.err);
    const url = first.io.out.match(/^Already serving Lock toggle at (http:\/\/127\.0\.0\.1:\d+\/)$/m)?.[1];
    assert.ok(url, `loser said: ${first.io.out} ${first.io.err}`);
    assert.equal(winner.child.exitCode, null);
    assert.equal(JSON.parse(readFileSync(join(dir, "serving.json"), "utf8")).pid, winner.child.pid);
    assert.equal(JSON.parse(readFileSync(join(dir, "serving.json"), "utf8")).url, url);
    assert.equal((await fetch(new URL("ping", url))).status, 200);
  } finally {
    a.child.kill();
    b.child.kill();
    await Promise.all([a.exited, b.exited]);
  }
});

test("serve never removes a serving.json that another process wrote", async () => {
  const { repo, dir } = setup();
  const s = await startServe(repo, dir, "--port", "0");
  const other = { pid: process.pid, url: "http://127.0.0.1:1/", started_at: "2026-01-01T00:00:00.000Z" };
  try {
    writeFileSync(join(dir, "serving.json"), JSON.stringify(other));
    s.child.kill("SIGTERM");
    await s.exited;
  } finally {
    s.stop();
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "serving.json"), "utf8")), other);
});

test("a live server for another run at serving.json's URL is not taken for this run's", async () => {
  const { repo, dir } = setup();
  const { servePage } = await import("./server.ts");
  let ready!: (url: string) => void;
  const listening = new Promise<string>((r) => (ready = r));
  const foreign = servePage({
    list: { title: "Other", intro: [], sections: [], key: "/somewhere/else#2026" },
    agent: "Agent", initial: {}, open: false, port: 0, save: async () => {}, onListen: ready,
  });
  const foreignUrl = await listening;
  writeFileSync(join(dir, "serving.json"), JSON.stringify({ pid: process.pid, url: foreignUrl, started_at: new Date().toISOString() }));
  try {
    const s = await startServe(repo, dir, "--port", "0");
    try {
      assert.notEqual(s.url, foreignUrl);
      assert.equal((await s.finish()).status, 204);
      assert.equal(await s.exited, 0, s.io.err);
    } finally {
      s.stop();
    }
  } finally {
    await fetch(new URL("finish", foreignUrl), { method: "POST", headers: { origin: foreignUrl.replace(/\/$/, "") } });
    await foreign;
  }
});

// ---- a run folder replaced while it is served ----

for (const [name, remake] of [["made again", true], ["deleted", false]] as const) {
  test(`serve stops without writing anything when its run folder is ${name}`, async () => {
    const { repo, dir } = setup();
    const s = await startServe(repo, dir, "--port", "0");
    try {
      assert.equal((await s.put({ "lock-route": { done: true } })).status, 204);
      rmSync(dir, { recursive: true });
      if (remake) assert.equal(cli(repo, {}, "init", "--title", "Second try").code, 0);
      assert.equal((await s.put({ "lock-route": { problem: true } })).status, 410, "the page keeps its unsaved changes");
      assert.equal(await s.exited, 1);
    } finally {
      s.stop();
    }
    assert.match(s.io.err, /its run folder was removed or replaced by another run; nothing more was saved/);
    assert.equal(existsSync(dir), remake);
    if (remake) assert.deepEqual(readdirSync(dir).sort(), ["evidence", "run.json"]);
  });
}

test("serve keeps saving while run.json is mid-edit", async () => {
  const { repo, dir } = setup();
  const s = await startServe(repo, dir, "--port", "0");
  try {
    writeFileSync(join(dir, "run.json"), '{ "schema_version": 1,');
    assert.equal((await s.put({ "lock-route": { done: true } })).status, 204);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8")), { "lock-route": { done: true } });
  } finally {
    s.stop();
    await s.exited;
  }
});

test("init in a folder whose run.json was deleted does not take over the old run's ticks", () => {
  for (const since of [[], ["--since", "HEAD~1"]]) {
    const { repo, dir } = setup();
    for (const f of ["page-state.json", "report.md", "finished"]) writeFileSync(join(dir, f), JSON.stringify({ "lock-route": { done: true } }));
    writeFileSync(join(dir, "evidence", "kept.txt"), "x");
    rmSync(join(dir, "run.json"));
    const r = cli(repo, {}, "init", ...since);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(readdirSync(dir).sort(), ["evidence", "run.json"]);
    assert.ok(existsSync(join(dir, "evidence", "kept.txt")));
  }
});

test("init on an existing run keeps its ticks", () => {
  const { repo, dir } = setup();
  writeFileSync(join(dir, "page-state.json"), "{}");
  assert.equal(cli(repo, {}, "init").code, 0);
  assert.ok(existsSync(join(dir, "page-state.json")));
});

// ---- Not covered entries a person asked for ----

test("requestedLines tells the agent what to do with each entry, redacted, and says nothing when there are none", async () => {
  const { requestedLines } = await import("./commands.ts");
  assert.deepEqual(requestedLines([]), []);
  assert.deepEqual(requestedLines([{ text: "B", note: "x" }]), [
    "Requested, not covered yet (1): turn these into checks, verify them, then serve this run again.",
    "- B: x",
  ]);
  const secret = `ghp_${"a1B2".repeat(9)}`;
  assert.equal(requestedLines([{ text: "B", note: secret }]).join().includes(secret), false);
});

for (const [how, extra] of [["Done", []], ["Timed out", ["--timeout-hours", "0.001"]]] as const) {
  test(`serve prints the requested entries when it ends: ${how}`, async () => {
    const { repo, dir } = setup();
    const run = readRun(dir);
    run.not_covered = ["Dark theme contrast", "Left alone"];
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
    const s = await startServe(repo, dir, "--port", "0", ...extra);
    try {
      assert.equal((await s.put({ [coverKey("Dark theme contrast")]: { done: true, note: "narrow too" } })).status, 204);
      if (how === "Done") await s.finish();
      assert.equal(await s.exited, 0, s.io.err);
    } finally {
      s.stop();
    }
    assert.match(s.io.out, new RegExp(`${how}: .*\\nRequested, not covered yet \\(1\\): .*\\n- Dark theme contrast: narrow too\\n`));
    assert.equal(s.io.out.includes("Left alone"), false);
  });
}
