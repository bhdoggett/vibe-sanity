import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./commands.ts";
import { masterMarkdown } from "./master-commands.ts";
import type { MasterFile } from "./master.ts";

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

function repo(origin?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-mrepo-")));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  if (origin) spawnSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return dir;
}

const MASTER: MasterFile = {
  schema_version: 1,
  app: "demo",
  repos: [{ name: "demo" }],
  areas: [{ heading: "Core", items: [{ id: "login", text: "Login works", added: { on: "2026-01-01", from: "bootstrap" } }] }],
};
const withMaster = (origin?: string) => {
  const dir = repo(origin);
  writeFileSync(join(dir, "vibe-sanity.master.json"), `${JSON.stringify(MASTER, null, 2)}\n`);
  return dir;
};

test("parseArgs collects every value and takes optional values", () => {
  const a = parseArgs(["--steps", "a", "--steps", "b", "--master", "--x"], ["steps"], ["master"]);
  assert.deepEqual(a.all.steps, ["a", "b"]);
  assert.equal(a.flags.steps, "b");
  assert.equal(a.flags.master, true);
  assert.equal(parseArgs(["--master", "p.json"], [], ["master"]).flags.master, "p.json");
});

test("master find prints nothing without a file", () => {
  const r = cli(repo(), "master", "find");
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
});

test("master find prints the root file", () => {
  const dir = withMaster();
  const r = cli(dir, "master", "find");
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), join(dir, "vibe-sanity.master.json"));
  assert.match(r.err, /\(1 items\)/);
});

test("master link lets a second repo find the file", () => {
  const a = withMaster("git@example.com:o/a.git");
  const b = repo("git@example.com:o/b.git");
  const file = join(a, "vibe-sanity.master.json");
  assert.equal(cli(b, "master", "find").out, "");
  const l = cli(b, "master", "link", file);
  assert.equal(l.code, 0, l.err);
  assert.equal(cli(b, "master", "find").out.trim(), file);
});

test("master link --checkout records the checkout, and needs an origin", () => {
  const b = repo("git@example.com:o/c.git");
  assert.equal(cli(b, "master", "link", "--checkout").code, 0);
  const links = JSON.parse(readFileSync(join(CONFIG, "masters.json"), "utf8"));
  assert.equal(links.checkouts["example.com/o/c"], b);
  const r = cli(repo(), "master", "link", "--checkout");
  assert.equal(r.code, 1);
  assert.match(r.err, /origin/);
});

test("master add then remove round-trips", () => {
  const dir = withMaster();
  const file = join(dir, "vibe-sanity.master.json");
  const before = readFileSync(file, "utf8");
  const add = cli(dir, "master", "add", "--area", "Core", "--id", "pay", "--text", "Pay works", "--steps", "open", "--steps", "pay", "--risk", "high");
  assert.equal(add.code, 0, add.err);
  const m = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(m.areas[0].items[1].steps, ["open", "pay"]);
  assert.deepEqual(m.areas[0].items[1].added, { on: new Date().toISOString().slice(0, 10), from: "manual" });
  const fresh = cli(dir, "master", "add", "--area", "Billing", "--id", "inv", "--text", "Invoice");
  assert.equal(fresh.code, 0, fresh.err);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).areas[1].heading, "Billing");
  assert.equal(cli(dir, "master", "remove", "inv").code, 0);
  assert.equal(cli(dir, "master", "remove", "pay").code, 0);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(after.areas[1].items.length, 0);
  after.areas.pop();
  writeFileSync(file, `${JSON.stringify(after, null, 2)}\n`);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("master add refuses a used id", () => {
  const dir = withMaster();
  const r = cli(dir, "master", "add", "--area", "Core", "--id", "login", "--text", "again");
  assert.equal(r.code, 1);
  assert.match(r.err, /login/);
});

test("master list, validate and the missing-file error", () => {
  const dir = withMaster();
  assert.equal(cli(dir, "master", "list").out.trim(), "Core · login · Login works");
  assert.equal(cli(dir, "master", "validate").code, 0);
  const none = cli(repo(), "master", "list");
  assert.equal(none.code, 1);
  assert.match(none.err, /No master checklist found; run master init or pass --master <path>/);
});

test("master render prints areas as headings and items as bullets with steps", () => {
  const m: MasterFile = structuredClone(MASTER);
  m.areas[0].items[0].steps = ["open the page", "sign in"];
  const md = masterMarkdown(m);
  assert.match(md, /^## Core$/m);
  assert.match(md, /^- Login works$/m);
  assert.match(md, /^ {2}1\. open the page$/m);
  const dir = withMaster();
  assert.match(cli(dir, "master", "render").out, /^## Core$/m);
});
