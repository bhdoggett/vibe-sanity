import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeFor } from "./history.ts";
import type { MasterFile } from "./master.ts";
import { masterSections } from "./master-run.ts";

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
  writeFileSync(join(dir, "page-state.json"), JSON.stringify({ login: { done: true } }));
  const r = cli(a, "report", dir);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes("person: checked, but repo api unknown"), r.out);
  assert.ok(r.out.includes("Master checklist (demo): 0 of 2 passed, 0 failed, 2 need a person."), r.out);
  assert.ok(r.out.includes("Master file `vibe-sanity.master.json` (sha256 `"), r.out);
  assert.ok(!r.out.includes(a), r.out);
});
