import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MASTER_FILE, findMaster, normalizeRemote, readMaster, repoNameFor, validateMaster, readLinks, writeLinks, writeMaster } from "./master.ts";
import type { MasterFile } from "./master.ts";

const EXAMPLE = {
  schema_version: 1,
  app: "Acme",
  repos: [
    { name: "web", remote: "git@github.com:acme/web.git" },
    { name: "api", remote: "git@github.com:acme/api.git" },
  ],
  areas: [
    {
      heading: "Sign in",
      note: "optional setup text",
      items: [
        {
          id: "sign-in-email",
          text: "Sign in with the seeded user's email and password: the dashboard opens",
          steps: ["Open /login", "Enter user@example.com / password", "Submit"],
          surface: "ui",
          risk: "high",
          repo: "web",
          paths: ["src/auth/", "src/pages/login.tsx"],
          added: { on: "2026-12-23", from: "bootstrap" },
        },
      ],
    },
  ],
};

const tmp = () => mkdtempSync(join(tmpdir(), "master-"));
const item = (o: Record<string, unknown>) => ({ text: "t", added: { on: "2026-12-23", from: "manual" }, ...o });

function repo(origin?: string): string {
  const d = tmp();
  const g = (...a: string[]) => spawnSync("git", a, { cwd: d, encoding: "utf8" });
  g("init", "-q");
  if (origin) g("remote", "add", "origin", origin);
  return d;
}

test("validateMaster accepts the spec example", () => {
  assert.deepEqual(validateMaster(EXAMPLE), []);
});

test("intro is an optional list of paragraphs, kept after app when written", () => {
  assert.deepEqual(validateMaster({ ...EXAMPLE, intro: ["Our words."] }), []);
  assert.deepEqual(validateMaster({ ...EXAMPLE, intro: "one string" }), ["intro must be a list of non-empty strings"]);
  const bad = structuredClone(EXAMPLE) as any;
  bad.areas[0].items[0].added = { on: "2026-01-01", from: "x", pr: -1, why: "" };
  const problems = validateMaster(bad);
  assert.ok(problems.some((p) => p.includes("added.pr must be a positive integer")), problems.join("; "));
  assert.ok(problems.some((p) => p.includes("added.why must be text")), problems.join("; "));
  const path = join(mkdtempSync(join(tmpdir(), "vs-intro-")), "m.json");
  writeMaster(path, { ...structuredClone(EXAMPLE), intro: ["Our words."] } as MasterFile);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8"))).slice(0, 3), ["schema_version", "app", "intro"]);
});

test("validateMaster lists every problem", () => {
  const bad = {
    ...EXAMPLE,
    areas: [
      {
        heading: "A",
        items: [
          item({ id: "one", repo: "web" }),
          item({ id: "one", repo: "web" }), // duplicate id
          item({ id: "two", repo: "nope" }), // repo not in repos
          item({ id: "three" }), // no repo with two repos
          item({ id: "four", repo: "web", uses: ["ghost"] }), // unknown uses
          item({ id: "five", repo: "web", status: "pass" }), // result field
          item({ id: "Bad Id", repo: "web" }), // bad id
        ],
      },
    ],
  };
  const problems = validateMaster(bad);
  assert.equal(problems.length, 6, problems.join("\n"));
  for (const p of problems) assert.match(p, /^item [^:]+: /);
});

test("writeMaster is stable", () => {
  const d = tmp();
  const f = join(d, "m.json");
  const shuffled = {
    areas: [{ items: [{ added: { from: "bootstrap", on: "2026-12-23" }, paths: ["a/"], repo: "web", risk: "high", surface: "ui", steps: ["s"], text: "t", id: "x" }], heading: "H" }],
    repos: [{ remote: "git@github.com:acme/web.git", name: "web" }, { name: "api" }],
    app: "Acme",
    schema_version: 1,
  } as unknown as MasterFile;
  writeMaster(f, shuffled);
  const first = readFileSync(f, "utf8");
  writeMaster(f, readMaster(f));
  assert.equal(readFileSync(f, "utf8"), first);
  assert.ok(first.endsWith("}\n"));
  const it = JSON.parse(first).areas[0].items[0];
  assert.deepEqual(Object.keys(it), ["id", "text", "steps", "surface", "risk", "repo", "paths", "added"]);
  assert.deepEqual(Object.keys(JSON.parse(first)), ["schema_version", "app", "repos", "areas"]);
  assert.match(first, /\n {2}"app"/);
});

test("readMaster throws listing every problem", () => {
  const f = join(tmp(), "m.json");
  writeFileSync(f, JSON.stringify({ ...EXAMPLE, app: "", areas: [{ heading: "A", items: [item({ id: "X" })] }] }));
  assert.throws(() => readMaster(f), /app must be[\s\S]*item X:/);
});

test("normalizeRemote matches ssh and https", () => {
  for (const u of [
    "git@github.com:a/b.git",
    "https://github.com/a/b",
    "ssh://git@github.com/a/b.git",
    "https://user:tok@github.com/a/b.git/",
    "https://GitHub.com/a/b.git",
  ])
    assert.equal(normalizeRemote(u), "github.com/a/b", u);
});

test("findMaster order", () => {
  const cfg = tmp();
  const env = { VIBE_SANITY_CONFIG: cfg };
  const root = repo("git@github.com:a/b.git");
  assert.equal(findMaster(root, { env }), null);
  const linked = join(tmp(), "linked.json");
  writeLinks({ masters: { "github.com/a/b": linked }, checkouts: {} }, env);
  assert.equal(findMaster(root, { env }), linked);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, MASTER_FILE), "{}");
  assert.equal(findMaster(root, { env }), join(root, MASTER_FILE));
  assert.equal(findMaster(root, { env, flag: "/x/y.json" }), "/x/y.json");
  assert.equal(findMaster(repo(), { env }), null);
});

test("repoNameFor", () => {
  const m = EXAMPLE as unknown as MasterFile;
  assert.equal(repoNameFor(m, repo("https://github.com/acme/api")), "api");
  assert.equal(repoNameFor(m, repo("https://github.com/other/thing")), null);
  const solo = { ...m, repos: [{ name: "app" }] };
  assert.equal(repoNameFor(solo, repo("https://github.com/any/thing")), "app");
  assert.equal(repoNameFor(solo, repo()), "app");
});

test("findMaster finds an https link from an ssh checkout", () => {
  const env = { VIBE_SANITY_CONFIG: tmp() };
  const linked = join(tmp(), "linked.json");
  writeLinks({ masters: { [normalizeRemote("https://github.com/a/b")]: linked }, checkouts: {} }, env);
  assert.equal(findMaster(repo("git@github.com:a/b.git"), { env }), linked);
});

test("readLinks: missing file is empty, a corrupt or misshapen one throws", () => {
  const dir = tmp();
  const env = { VIBE_SANITY_CONFIG: dir };
  assert.deepEqual(readLinks(env), { masters: {}, checkouts: {} });
  writeFileSync(join(dir, "masters.json"), "{not json");
  assert.throws(() => readLinks(env), /masters\.json.*not valid JSON/);
  writeFileSync(join(dir, "masters.json"), "[]");
  assert.throws(() => readLinks(env), /masters\.json.*must be an object/);
  writeFileSync(join(dir, "masters.json"), JSON.stringify({ masters: "x" }));
  assert.throws(() => readLinks(env), /must be an object/);
});
