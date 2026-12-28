import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { storeFor } from "./history.ts";
import { blockedRepos, masterStartMissing } from "./master-check.ts";
import type { MasterFile } from "./master.ts";

const CLI = new URL("./cli.ts", import.meta.url).pathname;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(origin: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vs-mcheck-")));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", origin);
  git(dir, "commit", "-q", "--allow-empty", "-m", "start");
  return dir;
}

const commit = (dir: string, msg = "next") => {
  git(dir, "commit", "-q", "--allow-empty", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
};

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
    { heading: "Billing", items: [{ id: "invoice", text: "Invoice lists", repo: "api", added }] },
    { heading: "Home", items: [{ id: "home", text: "Home loads", repo: "web", added }] },
  ],
};
const IDS = ["login", "invoice", "home"];

/** Two repos and a master run started in the first; `api` is known unless `unknown`. */
function setup(opts: { unknown?: boolean; master?: MasterFile; uncommitted?: boolean } = {}) {
  const env = {
    ...process.env,
    VIBE_SANITY_DATA: mkdtempSync(join(tmpdir(), "vs-data-")),
    VIBE_SANITY_CONFIG: mkdtempSync(join(tmpdir(), "vs-config-")),
  };
  const a = repo("git@example.com:o/web.git");
  const b = repo("git@example.com:o/api.git");
  const file = join(a, "vibe-sanity.master.json");
  writeFileSync(file, `${JSON.stringify(opts.master ?? MASTER, null, 2)}\n`);
  if (!opts.uncommitted) {
    git(a, "add", ".");
    git(a, "commit", "-q", "-m", "master");
  }
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: a, encoding: "utf8", env });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const init = cli("init", "--master", ...(opts.unknown ? [] : ["--repo", `api=${b}`]));
  assert.equal(init.code, 0, init.err);
  const dir = init.out.trim();
  const read = () => JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  const edit = (f: (run: any) => void) => {
    const run = read();
    f(run);
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
  };
  // The reviewer has been: a master-only run is not reviewed yet.
  edit((run) => { run.retired = [{ id: "old", text: "Old check", reason: "same as login", merged_into: "login" }]; });
  const item = (id: string) => read().sections.flatMap((s: any) => s.items).find((i: any) => i.id === id);
  const evidence = (id: string) => assert.equal(cli("run", dir, "--item", id, "--", process.execPath, "-e", "1").code, 0);
  const pass = (...ids: string[]) => {
    for (const id of ids) {
      evidence(id);
      const r = cli("set", dir, id, "pass");
      assert.equal(r.code, 0, r.err);
    }
  };
  return { a, b, dir, file, env, cli, read, edit, item, evidence, pass };
}

/** `validate` fails and says `what`. */
function refused(t: ReturnType<typeof setup>, what: RegExp) {
  const r = t.cli("validate", t.dir);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, what);
  return r.err;
}

test("a master file never committed doesn't block passes in its repo", () => {
  const t = setup({ uncommitted: true });
  t.pass(...IDS);
  assert.ok(t.item("home").evidence.every((e: any) => !e.dirty));
  const r = t.cli("validate", t.dir);
  assert.equal(r.code, 0, r.err);
  // Any other change is still uncommitted work.
  writeFileSync(join(t.a, "x.txt"), "x\n");
  t.evidence("home");
  assert.equal(t.item("home").evidence.at(-1).dirty, true);
  refused(t, /repo web had uncommitted changes/);
});

test("a full master run passes validate", () => {
  const t = setup();
  t.pass(...IDS);
  const r = t.cli("validate", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(t.cli("report", t.dir).code, 0);
});

test("a fix-round commit is accepted once the item is run again on it", () => {
  const t = setup();
  t.pass(...IDS);
  // An empty commit changes no code: the passes stand.
  commit(t.a, "empty");
  assert.equal(t.cli("validate", t.dir).code, 0);
  writeFileSync(join(t.a, "fix.txt"), "fix");
  git(t.a, "add", "fix.txt");
  git(t.a, "commit", "-q", "-m", "fix");
  refused(t, /master item home: can't pass: repo web moved from \w{7} to \w{7}; /);
  for (const id of IDS) t.evidence(id);
  const r = t.cli("validate", t.dir);
  assert.equal(r.code, 0, r.err);
});

test("a master item deleted from run.json is a problem", () => {
  const t = setup();
  t.edit((run) => { run.sections = run.sections.filter((s: any) => s.heading !== "Master: Billing"); });
  refused(t, /master item invoice is missing from the run; master items can't be removed or merged away; to drop one, use `master remove` on the master file/);
  // Editing the run's own id list changes nothing: the store has the start.
  t.edit((run) => { run.master.ids = ["login", "home"]; });
  refused(t, /master item invoice is missing/);
});

test("a master item moved into retired is still a problem", () => {
  const t = setup();
  t.edit((run) => {
    const [gone] = run.sections.splice(1, 1)[0].items;
    run.retired = [{ id: gone.id, text: gone.text, reason: "duplicate", merged_into: "login" }];
  });
  refused(t, /master item invoice is missing/);
});

test("without a start in the store, rule 1 uses run.json and the start is reported missing", () => {
  const t = setup();
  const store = storeFor(t.a, t.env);
  const prev = process.env.VIBE_SANITY_DATA;
  process.env.VIBE_SANITY_DATA = t.env.VIBE_SANITY_DATA;
  try {
    assert.equal(masterStartMissing(t.dir, t.read()), false);
    store.removeMasterStart(basename(t.dir));
    assert.equal(masterStartMissing(t.dir, t.read()), true);
  } finally {
    if (prev === undefined) delete process.env.VIBE_SANITY_DATA;
    else process.env.VIBE_SANITY_DATA = prev;
  }
  t.pass(...IDS);
  assert.equal(t.cli("validate", t.dir).code, 0);
  t.edit((run) => { run.sections.pop(); });
  refused(t, /master item home is missing/);
});

test("removing `master` from run.json turns nothing off", () => {
  const t = setup();
  t.edit((run) => { delete run.master; });
  refused(t, /started with a master checklist/);
});

test("a plain init in a removed master run's folder is a plain run", () => {
  const t = setup();
  rmSync(t.dir, { recursive: true });
  assert.equal(t.cli("init").code, 0);
  assert.equal(storeFor(t.a, t.env).readMasterStart(basename(t.dir)), undefined);
});

test("softened wording is refused", () => {
  const t = setup();
  t.edit((run) => { run.sections[0].items[0].text = "Login page renders"; });
  refused(t, /master item login: wording differs from the master checklist; edit the master file, not the run/);
  t.edit((run) => { run.sections[0].items[0].text = "Login works"; run.sections[0].items[0].steps = ["Open"]; });
  refused(t, /master item login: wording differs/);
});

test("removing surface is refused, and so is changing risk", () => {
  const master = structuredClone(MASTER);
  Object.assign(master.areas[2].items[0], { surface: "ui", risk: "high" });
  const t = setup({ master });
  t.edit((run) => { delete run.sections[2].items[0].surface; });
  refused(t, /master item home: surface or risk differ from the master checklist/);
  t.evidence("home");
  const r = t.cli("set", t.dir, "home", "pass");
  assert.equal(r.code, 1);
  assert.match(r.err, /surface or risk differ/);
  t.edit((run) => { Object.assign(run.sections[2].items[0], { surface: "ui", risk: "low" }); });
  refused(t, /master item home: surface or risk differ/);
});

test("a master item added by hand is flagged", () => {
  const t = setup();
  t.edit((run) => { run.sections[2].items.push({ id: "extra", text: "Extra", origin: "master", evidence: [] }); });
  refused(t, /master item extra: not in the master checklist's start/);
});

test("refresh unticks an older positional page state", () => {
  const t = setup();
  writeFileSync(join(t.dir, "page-state.json"), JSON.stringify({ "0.0": { done: true }, "2.0": { done: true } }));
  commit(t.b);
  const r = t.cli("master", "refresh", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(join(t.dir, "page-state.json"), "utf8")), {
    login: { done: false },
    home: { done: true },
  });
});

test("changing a master item's repos in the run is refused", () => {
  const t = setup({ unknown: true });
  t.edit((run) => { delete run.sections[0].items[0].uses; });
  refused(t, /master item login: repo or uses differ/);
});

test("editing the recorded repo commits in run.json is refused", () => {
  const t = setup();
  commit(t.b);
  t.edit((run) => { run.master.repos.api.commit = git(t.b, "rev-parse", "HEAD"); });
  refused(t, /the repos recorded in run.json differ/);
});

test("editing the master file mid-run does not break validate", () => {
  const t = setup();
  t.pass(...IDS);
  writeFileSync(t.file, readFileSync(t.file, "utf8").replace("Login works", "Login works with SSO"));
  const r = t.cli("validate", t.dir);
  assert.equal(r.code, 0, r.err);
});

test("evidence copied from an older commit is refused", () => {
  const t = setup();
  t.evidence("home");
  const old = git(t.a, "rev-parse", "HEAD~1");
  t.edit((run) => { run.sections[2].items[0].evidence[0].commit = old; });
  refused(t, new RegExp(`master item home: evidence from commit ${old.slice(0, 7)}`));
});

test("pass with an unknown repo is refused, and set refuses it too", () => {
  const t = setup({ unknown: true });
  t.evidence("login");
  const r = t.cli("set", t.dir, "login", "pass");
  assert.equal(r.code, 1);
  assert.match(r.err, /master item login: can't pass: repo api unknown; .*master link --checkout/);
  assert.equal(t.item("login").status, undefined);
  t.edit((run) => { run.sections[0].items[0].status = "pass"; });
  refused(t, /master item login: can't pass: repo api unknown/);
  assert.equal(t.cli("report", t.dir).code, 1);
  // Items that don't use api are not held back.
  t.edit((run) => { delete run.sections[0].items[0].status; });
  t.pass("home");
  assert.equal(t.cli("validate", t.dir).code, 0);
});

test("a repo that was dirty at init blocks its items", () => {
  const t = setup();
  writeFileSync(join(t.b, "x.txt"), "x");
  assert.equal(t.cli("master", "refresh", t.dir, "--repo", `api=${t.b}`).code, 0);
  t.evidence("invoice");
  const r = t.cli("set", t.dir, "invoice", "pass");
  assert.equal(r.code, 1);
  assert.match(r.err, /repo api had uncommitted changes/);
  rmSync(join(t.b, "x.txt"));
  const again = t.cli("master", "refresh", t.dir);
  assert.equal(again.code, 0, again.err);
  assert.equal(t.item("invoice").evidence.length, 0, "evidence taken against uncommitted code is cleared");
});

test("a commit in the other repo blocks only the items using it, and refresh clears them", () => {
  const t = setup();
  t.pass(...IDS);
  writeFileSync(join(t.dir, "page-state.json"), JSON.stringify({ login: { done: true, note: "ok" }, home: { done: true } }));
  const before = git(t.b, "rev-parse", "HEAD");
  const after = commit(t.b);
  const err = refused(t, new RegExp(`master item login: can't pass: repo api moved from ${before.slice(0, 7)} to ${after.slice(0, 7)}`));
  assert.match(err, /master item invoice: can't pass/);
  assert.doesNotMatch(err, /master item home/);
  assert.deepEqual(blockedRepos(t.read(), t.item("login"), t.a), ["api"]);
  assert.deepEqual(blockedRepos(t.read(), t.item("home"), t.a), []);

  // The checkout named at init is remembered.
  const r = t.cli("master", "refresh", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /login/);
  assert.match(r.out, /invoice/);
  assert.doesNotMatch(r.out, /home/);
  assert.equal(t.read().master.repos.api.commit, after);
  assert.equal(storeFor(t.a, t.env).readMasterStart(basename(t.dir))!.repos.api.commit, after);
  for (const id of ["login", "invoice"]) {
    assert.deepEqual([t.item(id).status, t.item(id).evidence], [undefined, []]);
  }
  assert.equal(t.item("home").status, "pass");
  assert.deepEqual(JSON.parse(readFileSync(join(t.dir, "page-state.json"), "utf8")), {
    login: { done: false, note: "ok" },
    home: { done: true },
  });
  assert.equal(t.cli("validate", t.dir).code, 0);
});

test("refresh refuses a run with no master checklist", () => {
  const t = setup();
  rmSync(t.dir, { recursive: true });
  const dir = t.cli("init").out.trim();
  const r = t.cli("master", "refresh", dir);
  assert.equal(r.code, 1);
  assert.match(r.err, /no master checklist/);
});

test("a dirty own-repo pass is refused", () => {
  const t = setup();
  writeFileSync(join(t.a, "x.txt"), "x");
  t.evidence("home");
  const r = t.cli("set", t.dir, "home", "pass");
  assert.equal(r.code, 1);
  assert.match(r.err, /master item home: can't pass: repo web had uncommitted changes/);
  // Committed and run again, it passes: only the newest evidence counts.
  git(t.a, "add", "x.txt");
  git(t.a, "commit", "-q", "-m", "x");
  t.pass("home");
  assert.equal(t.cli("validate", t.dir).code, 0);
});

test("blockedRepos for an item with no evidence follows the tree now", () => {
  const t = setup();
  assert.deepEqual(blockedRepos(t.read(), t.item("home"), t.a), []);
  writeFileSync(join(t.a, "x.txt"), "x");
  assert.deepEqual(blockedRepos(t.read(), t.item("home"), t.a), ["web"]);
});

test("committing the master file after promotion keeps own-repo passes", () => {
  const t = setup();
  t.edit((run) => {
    run.sections.unshift({ heading: "Change", items: [{ id: "export", text: "Export works", origin: "review", evidence: [], master_candidate: { area: "Home", reason: "major" } }] });
  });
  t.pass(...IDS);
  writeFileSync(join(t.dir, "page-state.json"), JSON.stringify({ "promote:export": { done: true } }));
  const p = t.cli("master", "promote", t.dir);
  assert.equal(p.code, 0, p.err);
  assert.match(readFileSync(t.file, "utf8"), /"export"/);
  // Uncommitted, the master file alone doesn't hold anything back.
  assert.equal(t.cli("validate", t.dir).code, 0);
  git(t.a, "add", "vibe-sanity.master.json");
  git(t.a, "commit", "-q", "-m", "promote");
  let r = t.cli("validate", t.dir);
  assert.equal(r.code, 0, r.err);
  r = t.cli("report", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(blockedRepos(t.read(), t.item("home"), t.a), []);

  // A dirty file beside it still holds them back.
  writeFileSync(join(t.a, "x.txt"), "x");
  refused(t, /master item home: can't pass: repo web had uncommitted changes/);
  // And so does a commit that changes anything else.
  git(t.a, "add", "x.txt");
  git(t.a, "commit", "-q", "-m", "code");
  refused(t, /master item home: can't pass: repo web moved from \w{7} to \w{7}/);
});

test("a commit touching the master file and code is a move", () => {
  const t = setup();
  t.pass("home");
  writeFileSync(t.file, readFileSync(t.file, "utf8").replace("Home loads", "Home loads fast"));
  writeFileSync(join(t.a, "x.txt"), "x");
  git(t.a, "add", ".");
  git(t.a, "commit", "-q", "-m", "both");
  refused(t, /master item home: can't pass: repo web moved/);
});

test("another repo's uncommitted edits after it was recorded block its items", () => {
  const t = setup();
  t.pass(...IDS);
  assert.equal(t.cli("validate", t.dir).code, 0);
  writeFileSync(join(t.b, "x.txt"), "x");
  const err = refused(t, /master item invoice: can't pass: repo api has uncommitted changes; commit or stash/);
  assert.match(err, /master item login: can't pass: repo api has uncommitted changes/);
  assert.doesNotMatch(err, /master item home/);
  rmSync(join(t.b, "x.txt"));
  assert.equal(t.cli("validate", t.dir).code, 0);
});

test("refresh also clears own-repo items whose evidence is from an older commit", () => {
  const t = setup();
  t.pass(...IDS);
  // Only the master file changed: nothing to clear.
  writeFileSync(t.file, readFileSync(t.file, "utf8").replace("Home loads", "Home loads fast"));
  git(t.a, "commit", "-q", "-am", "master");
  let r = t.cli("master", "refresh", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Nothing to clear/);
  writeFileSync(join(t.a, "fix.txt"), "fix");
  git(t.a, "add", "fix.txt");
  git(t.a, "commit", "-q", "-m", "fix");
  r = t.cli("master", "refresh", t.dir);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Cleared, run again: login, home/);
  assert.deepEqual([t.item("home").status, t.item("home").evidence], [undefined, []]);
  assert.equal(t.item("invoice").status, "pass");
  assert.equal(t.cli("validate", t.dir).code, 0);
});

test("a person's tick on an own-repo master item holds only on the commit it was made on", () => {
  const t = setup();
  const tick = (state: object) => writeFileSync(join(t.dir, "page-state.json"), JSON.stringify(state));
  const report = () => {
    const r = t.cli("report", t.dir);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  // Unstamped: made before ticks recorded their commit, or written by hand.
  tick({ home: { done: true } });
  assert.match(report(), /person: checked, but repo web ticked with no commit recorded/);
  const at = git(t.a, "rev-parse", "HEAD");
  tick({ home: { done: true, commit: at } });
  assert.match(report(), /Master checklist \(demo\): 1 of 3 passed/);
  // Committing only the master file keeps it.
  writeFileSync(t.file, readFileSync(t.file, "utf8").replace("Home loads", "Home loads fast"));
  git(t.a, "commit", "-q", "-am", "master");
  assert.match(report(), /Master checklist \(demo\): 1 of 3 passed/);
  // A code commit does not.
  writeFileSync(join(t.a, "fix.txt"), "fix");
  git(t.a, "add", "fix.txt");
  git(t.a, "commit", "-q", "-m", "fix");
  const out = report();
  assert.match(out, new RegExp(`person: checked, but repo web moved from ${at.slice(0, 7)} to \\w{7}`));
  assert.match(out, /Master checklist \(demo\): 0 of 3 passed/);
});
