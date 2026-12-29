import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PageState } from "./checklist.ts";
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

test("master render --html writes a page that says it is the master checklist, and when it was last updated", () => {
  const dir = withMaster();
  const page = join(dir, "master.html");
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
  // Never committed: the newest item's date, and that it has edits not committed.
  let r = cli(dir, "master", "render", "--html", "--output", page, "--no-open");
  assert.equal(r.code, 0, r.err);
  let html = readFileSync(page, "utf8");
  assert.match(html, /<p class="list-badge">Master sanity checklist<\/p>/);
  assert.match(html, /<h1>demo<\/h1>/);
  assert.match(html, /Last updated 2026-01-01, with edits not committed/);
  assert.match(html, /1 check in 1 area/);
  assert.match(html, /vibe-sanity\.master\.json/);
  assert.doesNotMatch(html, new RegExp(dir));
  // Committed: the commit's date.
  git("add", "vibe-sanity.master.json");
  git("commit", "-q", "-m", "master", "--date", "2026-03-04T10:00:00Z");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--amend", "--no-edit"], {
    cwd: dir,
    env: { ...process.env, GIT_COMMITTER_DATE: "2026-03-04T10:00:00Z" },
  });
  r = cli(dir, "master", "render", "--html", "--output", page, "--no-open");
  html = readFileSync(page, "utf8");
  assert.match(html, /Last updated 2026-03-04</);
  assert.doesNotMatch(html, /not committed/);
});

test("the draft review page is badged as a master checklist draft", async () => {
  const { draftChecklist } = await import("./master-commands.ts");
  assert.equal(draftChecklist(MASTER, "/x/vibe-sanity.master.draft.json").badge, "Master checklist draft");
});

test("each item on the master page says when it was added, from where, and why", async () => {
  const { masterChecklist } = await import("./master-commands.ts");
  const m: MasterFile = structuredClone(MASTER);
  m.areas[0].items.push(
    { id: "pay", text: "Pay works", added: { on: "2026-02-02", from: "web-gift-cards-abc1234", pr: 42, why: "Gift cards are a core way to pay" } },
    { id: "hand", text: "By hand", added: { on: "2026-02-03", from: "manual" } },
  );
  const items = masterChecklist(m, { file: "vibe-sanity.master.json", repo: "web" }).sections[0].items;
  assert.equal(items[0].provenance, "In the first list, 2026-01-01");
  assert.equal(items[1].provenance, "Added 2026-02-02 from PR #42. Why: Gift cards are a core way to pay");
  assert.equal(items[2].provenance, "Added by hand, 2026-02-03");
});

test("master add --why keeps the reason", () => {
  const dir = withMaster();
  const r = cli(dir, "master", "add", "--area", "Core", "--id", "x", "--text", "X works", "--why", "It broke in prod");
  assert.equal(r.code, 0, r.err);
  const item = JSON.parse(readFileSync(join(dir, "vibe-sanity.master.json"), "utf8")).areas[0].items[1];
  assert.equal(item.added.why, "It broke in prod");
});

test("on the master page each step can be marked as followed, as on a run's page", async () => {
  const { masterChecklist } = await import("./master-commands.ts");
  const { renderHtml } = await import("./checklist.ts");
  const m: MasterFile = structuredClone(MASTER);
  m.areas[0].items[0].steps = ["Open the site", "Sign in"];
  const html = renderHtml(masterChecklist(m, { file: "f.json" }));
  assert.match(html, /<button type="button" class="step" aria-pressed="false" aria-label="Step 2 followed">2<\/button>/);
  assert.doesNotMatch(html, /<ol class="plain-steps">/);
});

test("the team's own intro replaces the default one on the page and in markdown", async () => {
  const { masterChecklist } = await import("./master-commands.ts");
  const m: MasterFile = { ...structuredClone(MASTER), intro: ["Run before every Friday deploy.", "Ask **Sam** for test logins."] };
  assert.deepEqual(masterChecklist(m, { file: "f.json" }).intro, m.intro);
  assert.match(masterChecklist(MASTER, { file: "f.json" }).intro[0], /standing list/);
  assert.match(masterMarkdown(m), /^# demo\n\nRun before every Friday deploy\.\n\nAsk \*\*Sam\*\* for test logins\.\n\n## Core/);
});

test("master render --html by default writes into .vibe-sanity/, which git ignores, so the repo stays clean", () => {
  const dir = withMaster();
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: dir });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "m"], { cwd: dir });
  const r = cli(dir, "master", "render", "--html", "--no-open");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `Wrote ${join(dir, ".vibe-sanity", "master.html")}`);
  assert.ok(existsSync(join(dir, ".vibe-sanity", "master.html")));
  assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout, "");
});

test("master render --html shows the file's path in its repo when reached through a symlink", (t) => {
  // macOS's /tmp is a symlink to /private/tmp: git gives the resolved root.
  if (!existsSync("/tmp") || realpathSync("/tmp") === "/tmp") return t.skip("no symlinked /tmp here");
  const dir = mkdtempSync("/tmp/vs-sym-");
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "vibe-sanity.master.json"), `${JSON.stringify(MASTER, null, 2)}\n`);
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"], { cwd: dir });
  const page = join(dir, "p.html");
  const r = cli(dir, "master", "render", "--html", "--master", join(dir, "vibe-sanity.master.json"), "--output", page, "--no-open");
  assert.equal(r.code, 0, r.err);
  const html = readFileSync(page, "utf8");
  assert.match(html, /<span aria-hidden="true"> \/ <\/span>vibe-sanity\.master\.json<span/);
  assert.doesNotMatch(html, /\.\.\//);
});

test("the master page keeps its ticks under its own key, and --output makes missing folders", async () => {
  const { masterChecklist } = await import("./master-commands.ts");
  assert.equal(masterChecklist(MASTER, { file: "vibe-sanity.master.json", repo: "web" }).key, "master:web/vibe-sanity.master.json");
  const dir = withMaster();
  const page = join(dir, "out", "deep", "m.html");
  const r = cli(dir, "master", "render", "--html", "--output", page, "--no-open");
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(page));
});

const FILE = "vibe-sanity.master.json";
const DRAFT = "vibe-sanity.master.draft.json";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const boot = (id: string) => ({ id, text: `${id} works`, added: { on: "2026-01-01", from: "bootstrap" } });

/** A repo holding a filled draft, as the cartographer leaves it. */
function withDraft(change: (m: MasterFile) => void = () => {}) {
  const dir = repo();
  const m: MasterFile = {
    schema_version: 1,
    app: "demo",
    repos: [{ name: "demo" }],
    areas: [
      { heading: "Core", items: [boot("login"), boot("logout")] },
      { heading: "Billing", items: [boot("pay")] },
    ],
    not_covered: ["Cron job: needs production"],
  };
  change(m);
  const draft = join(dir, DRAFT);
  writeFileSync(draft, JSON.stringify(m));
  return { dir, draft, file: join(dir, FILE) };
}

test("master init writes a draft with repos and refuses when the file exists", () => {
  const web = repo("https://bob:s3cret@example.com/o/web.git");
  const api = repo("git@example.com:o/api.git");
  const r = cli(web, "master", "init", "--app", "Acme", "--repo", `api=${api}`);
  assert.equal(r.code, 0, r.err);
  const draft = join(web, DRAFT);
  assert.deepEqual(json(draft), {
    schema_version: 1,
    app: "Acme",
    repos: [
      { name: "web", remote: "https://example.com/o/web.git" },
      { name: "api", remote: "git@example.com:o/api.git" },
    ],
    areas: [],
    not_covered: [],
  });
  assert.equal(r.out, `${draft}\nweb: ${web}\napi: ${api}\n`);
  assert.equal(cli(web, "master", "validate", "--master", draft).code, 0);

  // A draft being filled is not written over.
  const again = cli(web, "master", "init", "--app", "Acme");
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
  assert.equal(json(draft).repos.length, 2);

  const dir = withMaster();
  const no = cli(dir, "master", "init", "--app", "Acme");
  assert.equal(no.code, 1);
  assert.match(no.err, /already exists/);
  assert.ok(!existsSync(join(dir, DRAFT)));
});

test("master init takes --output and refuses bad input", () => {
  const dir = repo();
  const out = join(dir, "lists", "app.json");
  const r = cli(dir, "master", "init", "--app", "Acme", "--output", out);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(join(dir, "lists", "app.draft.json")));
  assert.equal(cli(dir, "master", "init").code, 2);
  assert.equal(cli(dir, "master", "init", "--app", "A", "--output", join(dir, "list")).code, 2);
  assert.equal(cli(dir, "master", "init", "--app", "A", "--repo", dir).code, 2);
  const gone = cli(dir, "master", "init", "--app", "A", "--repo", `api=${join(dir, "nope")}`);
  assert.equal(gone.code, 1);
  assert.match(gone.err, /api/);
  assert.ok(!existsSync(join(dir, DRAFT)));
});

/** Serves a draft, saves `state` over the page's starting one, and presses Done. */
async function review(t: TestContext, dir: string, draft: string, change: (state: PageState) => void, end: "done" | "kill" = "done") {
  const child = spawn(process.execPath, [CLI, "master", "review", draft, "--no-open"], {
    cwd: dir,
    env: { ...process.env, VIBE_SANITY_DATA: DATA, VIBE_SANITY_CONFIG: CONFIG },
  });
  t.after(() => void child.kill());
  let out = "";
  const exited = new Promise<number | null>((done) => child.on("close", done));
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
  const page = await (await fetch(url)).text();
  const state = (await (await fetch(new URL("state", url))).json()) as PageState;
  const started = structuredClone(state);
  change(state);
  const put = await fetch(new URL("state", url), { method: "PUT", headers, body: JSON.stringify(state) });
  assert.equal(put.status, 204);
  // "kill": the server dies before Done, as on Ctrl-C.
  if (end === "kill") child.kill("SIGINT");
  else await fetch(new URL("finish", url), { method: "POST", headers: { origin } });
  return { code: await exited, out, page, started };
}

test("master review keeps only ticked items", async (t) => {
  const { dir, draft, file } = withDraft();
  const r = await review(t, dir, draft, (s) => {
    s.login = { ...s.login, note: "use the seeded user" };
    s.logout = { done: false };
    s.pay = { done: false, skipped: true };
  });
  assert.equal(r.code, 0, r.out);
  const ticked = { done: true, seeded: false };
  assert.deepEqual(r.started, { login: ticked, logout: ticked, pay: ticked });
  assert.match(r.page, /Cron job: needs production/);
  assert.match(r.page, /data-id="pay"/);
  const m = json(file);
  assert.deepEqual(m.areas.map((a: { heading: string }) => a.heading), ["Core"]);
  assert.deepEqual(m.areas[0].items, [boot("login")]);
  assert.deepEqual(m.not_covered, ["Cron job: needs production"]);
  assert.ok(!existsSync(draft));
  assert.match(r.out, /Kept 1 check, dropped 2/);
  assert.match(r.out, /login: use the seeded user/);
});

test("master review shows a draft's steps as text that cannot untick the check", async (t) => {
  const { dir, draft, file } = withDraft((m) => (m.areas[0].items[0].steps = ["Open /login", "Submit"]));
  const r = await review(t, dir, draft, () => {});
  assert.equal(r.code, 0, r.out);
  assert.match(r.page, /<ol class="plain-steps"><li>Open \/login<\/li><li>Submit<\/li><\/ol>/);
  assert.doesNotMatch(r.page, /<ol class="how">|class="step"/);
  assert.match(r.page, /Problem and Skip also untick a check/);
  assert.match(r.page, /Not covered \(no check yet\)/);
  assert.doesNotMatch(r.page, /lower risk/);
  assert.deepEqual(json(file).areas[0].items[0].steps, ["Open /login", "Submit"]);
});

test("a second master review keeps the earlier unticks", async (t) => {
  const { dir, draft, file } = withDraft();
  const saved = `${draft}.state.json`;
  await review(t, dir, draft, (s) => (s.logout = { done: false }), "kill");
  assert.ok(!existsSync(file));
  assert.equal(json(saved).logout.done, false);
  // An id that has since left the draft is ignored.
  writeFileSync(saved, JSON.stringify({ ...json(saved), gone: { done: true } }));
  const r = await review(t, dir, draft, () => {});
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.started, { login: { done: true, seeded: false }, logout: { done: false }, pay: { done: true, seeded: false } });
  assert.deepEqual(json(file).areas.flatMap((a: { items: { id: string }[] }) => a.items.map((i) => i.id)), ["login", "pay"]);
  assert.ok(!existsSync(saved));
});

test("master review stops on unreadable saved ticks, and init clears old ones", () => {
  const { dir, draft, file } = withDraft();
  writeFileSync(`${draft}.state.json`, "{broken");
  const r = cli(dir, "master", "review", draft, "--no-open", "--timeout-hours", "0.0001");
  assert.equal(r.code, 1);
  assert.match(r.err, /state\.json/);
  assert.ok(!existsSync(file));
  rmSync(draft);
  assert.equal(cli(dir, "master", "init", "--app", "demo").code, 0);
  assert.ok(!existsSync(`${draft}.state.json`));
});

test("master init refuses a repo name given twice", () => {
  const web = repo("git@example.com:o/web.git");
  const a = repo("git@example.com:o/a.git");
  const b = repo("git@example.com:o/b.git");
  const r = cli(web, "master", "init", "--app", "A", "--repo", `api=${a}`, "--repo", `api=${b}`);
  assert.equal(r.code, 2);
  assert.match(r.err, /api.*twice/);
  assert.ok(!existsSync(join(web, DRAFT)));
});

test("master review with everything unticked writes nothing", async (t) => {
  const { dir, draft, file } = withDraft();
  const r = await review(t, dir, draft, (s) => {
    for (const id of Object.keys(s)) delete s[id];
  });
  assert.equal(r.code, 1, r.out);
  assert.ok(!existsSync(file));
  assert.ok(existsSync(draft));
});

test("master review on timeout writes nothing", () => {
  const { dir, draft, file } = withDraft();
  const r = cli(dir, "master", "review", draft, "--no-open", "--timeout-hours", "0.0001");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Timed out/);
  assert.ok(!existsSync(file));
  assert.ok(existsSync(draft));
});

test("master review refuses a draft it must not write from", () => {
  const run = (d: { dir: string; draft: string }) =>
    cli(d.dir, "master", "review", d.draft, "--no-open", "--timeout-hours", "0.0001");
  const manual = run(withDraft((m) => (m.areas[0].items[0].added.from = "manual")));
  assert.equal(manual.code, 1);
  assert.match(manual.err, /bootstrap.*login/);
  const invalid = run(withDraft((m) => (m.areas[0].items[0].text = "")));
  assert.equal(invalid.code, 1);
  assert.match(invalid.err, /text must be/);
  const empty = run(withDraft((m) => (m.areas = [])));
  assert.equal(empty.code, 1);
  assert.match(empty.err, /no checks/);
  const d = withDraft();
  writeFileSync(d.file, "keep me");
  const taken = run(d);
  assert.equal(taken.code, 1);
  assert.match(taken.err, /already exists/);
  assert.equal(readFileSync(d.file, "utf8"), "keep me");
  const named = cli(d.dir, "master", "review", d.file);
  assert.equal(named.code, 2);
  assert.match(named.err, /\.draft\.json/);
});
