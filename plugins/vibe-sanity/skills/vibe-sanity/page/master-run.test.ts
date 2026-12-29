import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { storeFor } from "./history.ts";
import type { MasterFile } from "./master.ts";
import { masterSections, promote } from "./master-run.ts";

const CLI = new URL("./cli.ts", import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), "vs-data-"));
const CONFIG = mkdtempSync(join(tmpdir(), "vs-config-"));

function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, VIBE_SANITY_DATA: DATA, VIBE_SANITY_CONFIG: CONFIG },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(origin: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-mrun-")));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", origin);
  git(dir, "commit", "-q", "--allow-empty", "-m", "start");
  return dir;
}

const added = { on: "2026-01-01", from: "bootstrap" };
const MASTER: MasterFile = {
  schema_version: 1,
  app: "demo",
  repos: [
    { name: "web", remote: "git@example.com:o/web.git" },
    { name: "api", remote: "git@example.com:o/api.git" },
  ],
  areas: [
    { heading: "Sign in", items: [{ id: "login", text: "Login works", repo: "web", uses: ["api"], steps: ["Open", "Sign in"], added }] },
    { heading: "Billing", note: "n", items: [{ id: "invoice", text: "Invoice lists", repo: "api", risk: "high", added }] },
  ],
};

function setup(master: unknown = MASTER) {
  const a = repo("git@example.com:o/web.git");
  const b = repo("git@example.com:o/api.git");
  writeFileSync(join(a, "vibe-sanity.master.json"), `${JSON.stringify(master, null, 2)}\n`);
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "master");
  return { a, b };
}
const runIn = (dir: string) => JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
/** What the reviewer leaves: here one retired item, so a master-only run counts as reviewed. */
const reviewed = (dir: string) => {
  const run = runIn(dir);
  run.retired = [{ id: "old", text: "Old check", reason: "same as login", merged_into: "login" }];
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
};

test("masterSections: one section per area, origin master, no status", () => {
  const s = masterSections(MASTER);
  assert.deepEqual(s.map((x) => x.heading), ["Master: Sign in", "Master: Billing"]);
  assert.equal(s[1].note, "n");
  const it = s[0].items[0];
  assert.deepEqual([it.origin, it.status, it.evidence, it.repo, it.uses], ["master", undefined, [], "web", ["api"]]);
});

test("init --master copies every master item after the run's sections", () => {
  const { a, b } = setup();
  const r = cli(a, "init", "--master", "--repo", `api=${b}`);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Master checklist: 2 items from /);
  const run = runIn(r.out.trim());
  assert.deepEqual(run.sections.map((s: { heading: string }) => s.heading), ["Master: Sign in", "Master: Billing"]);
  for (const s of run.sections) for (const i of s.items) assert.deepEqual([i.origin, i.status], ["master", undefined]);
  assert.deepEqual(run.master.ids, ["login", "invoice"]);
  assert.equal(run.master.repo, "web");
  assert.equal(run.master.app, "demo");
  const start = storeFor(a, { VIBE_SANITY_DATA: DATA }).readMasterStart(r.out.trim().split("/").pop()!);
  assert.deepEqual(start?.items.map((i) => i.id), ["login", "invoice"]);
});

test("init --master records repo commits", () => {
  const { a, b } = setup();
  const ok = cli(a, "init", "--master", "--repo", `api=${b}`);
  const run = runIn(ok.out.trim());
  assert.equal(run.master.repos.api.commit, git(b, "rev-parse", "HEAD"));
  assert.equal(run.master.repos.api.dirty, false);
  assert.equal(run.master.repos.web.commit, git(a, "rev-parse", "HEAD"));

  git(a, "checkout", "-q", "-b", "other");
  const miss = cli(a, "init", "--master");
  assert.equal(miss.code, 0, miss.err);
  assert.deepEqual(runIn(miss.out.trim()).master.repos.api, {});
  assert.match(miss.err, /api: no known checkout/);
});

test("init records master_ref without --master, and adds no items", () => {
  const { a } = setup();
  const r = cli(a, "init");
  assert.equal(r.code, 0, r.err);
  const run = runIn(r.out.trim());
  assert.equal(run.master_ref.path, join(a, "vibe-sanity.master.json"));
  assert.equal(run.master, undefined);
  assert.deepEqual(run.sections, []);
});

test("init --master refuses a broken master file and makes nothing", () => {
  const bad = structuredClone(MASTER);
  bad.areas[1].items[0].id = "login";
  bad.areas[1].items[0].repo = "nope";
  const { a } = setup(bad);
  const r = cli(a, "init", "--master");
  assert.equal(r.code, 1);
  assert.match(r.err, /duplicate id/);
  assert.match(r.err, /"nope" is not in repos/);
  assert.equal(existsSync(join(a, ".vibe-sanity", "runs")), false);
  const data = join(DATA, "repos");
  const masterStarts = existsSync(data)
    ? readdirSync(data, { recursive: true }).filter((f) => String(f).endsWith(".master.json") && String(f).includes("main-"))
    : [];
  assert.equal(masterStarts.some((f) => String(f).includes(git(a, "rev-parse", "HEAD").slice(0, 7))), false);
});

test("init --master refuses a repo that is not in the file", () => {
  const { a } = setup();
  git(a, "remote", "set-url", "origin", "git@example.com:o/other.git");
  const r = cli(a, "init", "--master");
  assert.equal(r.code, 1);
  assert.match(r.err, /this repo is not in .*repos; add it/);
  assert.equal(existsSync(join(a, ".vibe-sanity", "runs")), false);
});

test("init --repo <dir> keeps its meaning", () => {
  const { a } = setup();
  const r = cli(tmpdir(), "init", "--repo", a);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.trim().startsWith(join(a, ".vibe-sanity", "runs")));
});

test("report holds back a tick on an item whose repo is unknown, and prints no local path", () => {
  const { a } = setup();
  const dir = cli(a, "init", "--master").out.trim();
  reviewed(dir);
  writeFileSync(join(dir, "page-state.json"), JSON.stringify({ login: { done: true, commit: git(a, "rev-parse", "HEAD") } }));
  const r = cli(a, "report", dir);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes("person: checked, but repo api unknown"), r.out);
  assert.ok(r.out.includes("Master checklist (demo): 0 of 2 passed, 0 failed, 2 need a person."), r.out);
  assert.ok(r.out.includes("Master file `vibe-sanity.master.json` (sha256 `"), r.out);
  assert.ok(!r.out.includes(a), r.out);
});

const FILE = "vibe-sanity.master.json";
const masterIn = (dir: string): MasterFile => JSON.parse(readFileSync(join(dir, FILE), "utf8"));
const candidate = (id: string, area: string) => ({
  id,
  text: `${id} works`,
  steps: ["Open it"],
  surface: "cli",
  risk: "high",
  paths: ["src"],
  origin: "review",
  status: "needs_human",
  note: "look",
  evidence: [],
  master_candidate: { area, reason: "major" },
});

/** A run in `a` with these candidates, all ticked for promotion unless `ticks` says otherwise. */
function promoRun(a: string, items: object[], ticks?: Record<string, { done: boolean }>, ...init: string[]) {
  const r = cli(a, "init", ...init);
  assert.equal(r.code, 0, r.err);
  const dir = r.out.trim();
  const run = runIn(dir);
  run.sections.push({ heading: "This change", items });
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  const state = ticks ?? Object.fromEntries(items.map((i) => [`promote:${(i as { id: string }).id}`, { done: true }]));
  writeFileSync(join(dir, "page-state.json"), JSON.stringify(state));
  return dir;
}

test("ticked candidates are appended under their area", () => {
  const { a } = setup();
  const dir = promoRun(a, [candidate("export", "Reports"), candidate("logout", "Sign in"), candidate("nope", "Sign in")], {
    "promote:export": { done: true },
    "promote:logout": { done: true },
  });
  const r = cli(a, "master", "promote", dir);
  assert.equal(r.code, 0, r.err);
  const path = join(a, FILE);
  assert.ok(r.out.includes(`Added 2 checks to ${path}: export, logout. The master checklist changed in web; commit it there.`), r.out);
  const m = masterIn(a);
  assert.deepEqual(m.areas.map((x) => x.heading), ["Sign in", "Billing", "Reports"]);
  assert.deepEqual(m.areas[0].items.map((x) => x.id), ["login", "logout"]);
  assert.deepEqual(m.areas[2].items[0], {
    id: "export",
    text: "export works",
    steps: ["Open it"],
    surface: "cli",
    risk: "high",
    repo: "web",
    paths: ["src"],
    added: { on: new Date().toISOString().slice(0, 10), from: basename(dir), why: "major" },
  });
  assert.deepEqual(runIn(dir).promoted, ["export", "logout"]);
});

test("promote twice adds nothing the second time", () => {
  const { a } = setup();
  const dir = promoRun(a, [candidate("export", "Reports")]);
  assert.equal(cli(a, "master", "promote", dir).code, 0);
  const first = readFileSync(join(a, FILE), "utf8");
  const r = cli(a, "master", "promote", dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Nothing to promote/);
  assert.equal(readFileSync(join(a, FILE), "utf8"), first);
});

test("an id collision gets the branch suffix", () => {
  const { a } = setup();
  git(a, "checkout", "-q", "-b", "Fix/Login_2");
  for (let n = 0; n < 3; n++) {
    const dir = promoRun(a, [candidate("login", "Sign in")], undefined);
    const r = cli(a, "master", "promote", dir);
    assert.equal(r.code, 0, r.err);
    rmSync(dir, { recursive: true });
  }
  assert.deepEqual(masterIn(a).areas[0].items.map((x) => x.id), ["login", "login-fix-login-2", "login-fix-login-2-2", "login-fix-login-2-3"]);
});

test("promote never creates a master file", () => {
  const { a } = setup();
  const dir = promoRun(a, [candidate("export", "Reports")]);
  rmSync(join(a, FILE));
  const r = cli(a, "master", "promote", dir);
  assert.equal(r.code, 1);
  assert.match(r.err, /Nothing added: there is no master file at /);
  // The same from the function Done calls.
  const state = { "promote:export": { done: true } };
  assert.deepEqual(promote(dir, runIn(dir), state, join(a, FILE), a), { added: [] });
  assert.equal(existsSync(join(a, FILE)), false);
  assert.equal(runIn(dir).promoted, undefined);
});

test("after a promotion dirties only the master file, a tick on an own-repo master item is not held back", () => {
  const { a, b } = setup();
  const dir = promoRun(a, [candidate("export", "Reports")], undefined, "--master", "--repo", `api=${b}`);
  assert.equal(cli(a, "master", "promote", dir).code, 0);
  assert.match(git(a, "status", "--porcelain"), /vibe-sanity\.master\.json/);
  writeFileSync(join(dir, "page-state.json"), JSON.stringify({ login: { done: true, commit: git(a, "rev-parse", "HEAD") } }));
  const r = cli(a, "report", dir);
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes("had uncommitted changes"), r.out);
  assert.ok(r.out.includes("Master checklist (demo): 1 of 2 passed"), r.out);
  // Any other change still holds it back.
  writeFileSync(join(a, "other.txt"), "x");
  const held = cli(a, "report", dir);
  assert.ok(held.out.includes("web had uncommitted changes"), held.out);
});

test("Done on the page promotes", async (t) => {
  const { a } = setup();
  const dir = promoRun(a, [candidate("x", "Reports")], {});
  const child = spawn(process.execPath, [CLI, "serve", dir, "--no-open"], {
    cwd: a,
    env: { ...process.env, VIBE_SANITY_DATA: DATA, VIBE_SANITY_CONFIG: CONFIG },
  });
  t.after(() => void child.kill());
  let out = "";
  const exited = new Promise<number | null>((done) => child.on("exit", done));
  const url = await new Promise<string>((ready, failed) => {
    const seen = (chunk: Buffer) => {
      out += chunk;
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/);
      if (m) ready(m[0]);
    };
    child.stdout.on("data", seen);
    child.stderr.on("data", seen);
    child.on("exit", () => failed(new Error(out)));
  });
  const origin = new URL(url).origin;
  const headers = { origin, "content-type": "application/json" };
  const put = await fetch(new URL("state", url), { method: "PUT", headers, body: JSON.stringify({ "promote:x": { done: true } }) });
  assert.equal(put.status, 204);
  assert.equal(masterIn(a).areas.length, 2, "nothing is promoted before Done");
  await fetch(new URL("finish", url), { method: "POST", headers: { origin } });
  assert.equal(await exited, 0, out);
  assert.ok(out.includes(`Added 1 check to ${join(a, FILE)}: x.`), out);
  assert.equal(masterIn(a).areas[2].items[0].id, "x");
  assert.deepEqual(runIn(dir).promoted, ["x"]);
});

test("serve stamps HEAD on a master item's tick, and keeps the stamp while it stays ticked", async (t) => {
  const { a, b } = setup();
  const dir = cli(a, "init", "--master", "--repo", `api=${b}`).out.trim();
  reviewed(dir);
  const child = spawn(process.execPath, [CLI, "serve", dir, "--no-open"], {
    cwd: a,
    env: { ...process.env, VIBE_SANITY_DATA: DATA, VIBE_SANITY_CONFIG: CONFIG },
  });
  t.after(() => void child.kill());
  let out = "";
  const url = await new Promise<string>((ready, failed) => {
    const seen = (chunk: Buffer) => {
      out += chunk;
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/);
      if (m) ready(m[0]);
    };
    child.stdout.on("data", seen);
    child.stderr.on("data", seen);
    child.on("exit", () => failed(new Error(out)));
  });
  const headers = { origin: new URL(url).origin, "content-type": "application/json" };
  const put = async (state: object) => {
    const r = await fetch(new URL("state", url), { method: "PUT", headers, body: JSON.stringify(state) });
    assert.equal(r.status, 204);
    return JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8"));
  };
  const first = git(a, "rev-parse", "HEAD");
  // A page can't set the stamp itself.
  let saved = await put({ invoice: { done: true, commit: "f".repeat(40) } });
  assert.equal(saved.invoice.commit, first);
  writeFileSync(join(a, "fix.txt"), "fix");
  git(a, "add", "fix.txt");
  git(a, "commit", "-q", "-m", "fix");
  const second = git(a, "rev-parse", "HEAD");
  saved = await put({ invoice: { done: true }, login: { done: true } });
  assert.equal(saved.invoice.commit, first, "a tick kept across a commit keeps its commit");
  assert.equal(saved.login.commit, second);
  saved = await put({ invoice: { done: false }, login: { done: true } });
  assert.equal(saved.invoice.commit, undefined);
  saved = await put({ invoice: { done: true }, login: { done: true } });
  assert.equal(saved.invoice.commit, second, "ticked again, it gets the commit now");
});

test("init says how to fix a dirty repo: refresh for another repo, commit first for this one", () => {
  const { a, b } = setup();
  writeFileSync(join(b, "x.txt"), "x");
  writeFileSync(join(a, "y.txt"), "y");
  const r = cli(a, "init", "--master", "--repo", `api=${b}`);
  assert.equal(r.code, 0, r.err);
  const dir = r.out.trim();
  assert.ok(r.err.includes(`api: has uncommitted changes; commit them there, then \`master refresh ${dir}\``), r.err);
  assert.ok(r.err.includes("web: has uncommitted changes; commit them before the verifier runs"), r.err);
  assert.doesNotMatch(r.err, /init again/);
});

test("an unknown master subcommand names them", () => {
  const { a } = setup();
  const r = cli(a, "master", "bogus");
  assert.equal(r.code, 2);
  assert.match(r.err, /^master: unknown subcommand bogus; one of init, review, find, link, add, remove, list, render, validate, refresh, promote \(see `cli\.ts master` in the usage\)$/m);
});
