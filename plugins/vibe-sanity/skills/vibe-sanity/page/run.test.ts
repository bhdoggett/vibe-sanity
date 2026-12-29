import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverKey, renderHtml } from "./checklist.ts";
import type { MasterFile } from "./master.ts";
import { blockedReasons } from "./master-check.ts";
import { draftChecklist, masterChecklist } from "./master-commands.ts";
import {
  buildReport,
  commitMark,
  coverRequests,
  type Evidence,
  pageStateForRun,
  reportMarkdown,
  type Run,
  type RunItem,
  runFolderName,
  runToChecklist,
  sha256File,
  validateRun,
} from "./run.ts";

const C1 = "1111111111111111111111111111111111111111";
const C2 = "2222222222222222222222222222222222222222";

const ev = (kind: Evidence["kind"], extra: Partial<Evidence> = {}): Evidence => ({
  kind,
  origin: "verifier",
  summary: `${kind} evidence`,
  text: kind === "recording" || kind === "screenshot" ? undefined : "something seen",
  commit: C1,
  ...extra,
});

const item = (id: string, extra: Partial<RunItem> = {}): RunItem => ({
  id,
  text: `Check ${id}`,
  origin: "review",
  evidence: [],
  ...extra,
});

function makeRun(items: RunItem[], extra: Partial<Run> = {}): Run {
  return {
    schema_version: 1,
    title: "PR 7",
    branch: "feature",
    commit: C1,
    dirty: false,
    created_at: "2026-12-21T00:00:00Z",
    roles: { separate: true },
    sections: [{ heading: "Core", items }],
    not_covered: ["Copy on the empty state"],
    ...extra,
  };
}

function runDirWith(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "vs-run-"));
  mkdirSync(join(dir, "evidence"));
  for (const [p, body] of Object.entries(files)) writeFileSync(join(dir, p), body);
  return dir;
}

const problems = (run: Run, dir = runDirWith()) => validateRun(run, { dir });

test("a run with evidence for every status is valid", () => {
  const dir = runDirWith({ "evidence/a.gif": "GIF89a" });
  const sha = sha256File(join(dir, "evidence/a.gif"));
  const run = makeRun([
    item("ui-pass", { surface: "ui", status: "pass", evidence: [ev("recording", { path: "evidence/a.gif", sha256: sha })] }),
    item("api-pass", { surface: "api", status: "pass", evidence: [ev("http")] }),
    item("broken", { status: "fail", evidence: [ev("http")] }),
    item("unit", { status: "covered", evidence: [ev("test")] }),
    item("no-creds", { status: "blocked", note: "no S3 credentials" }),
    item("looks", { status: "needs_human", note: "layout on a phone" }),
    item("later", { status: "skip", note: "out of scope" }),
    item("not-run-yet"),
  ]);
  assert.deepEqual(problems(run, dir), []);
});

test("pass and fail without evidence are rejected", () => {
  const p = problems(makeRun([item("a", { status: "pass" }), item("b", { status: "fail" })]));
  assert.deepEqual(p, ["item a: pass needs evidence", "item b: fail needs evidence"]);
});

test("a ui pass needs a recording; code-reading alone can't pass anything", () => {
  const p = problems(makeRun([
    item("ui", { surface: "ui", status: "pass", evidence: [ev("http")] }),
    item("read", { status: "pass", evidence: [ev("code")] }),
  ]));
  assert.match(p[0], /^item ui: a ui pass needs a recording/);
  assert.match(p[1], /^item read: pass needs evidence from running it/);
});

test("covered needs test evidence; blocked, needs_human and skip need a reason", () => {
  const p = problems(makeRun([
    item("c", { status: "covered", evidence: [ev("http")] }),
    item("b", { status: "blocked" }),
    item("h", { status: "needs_human", note: "  " }),
    item("s", { status: "skip" }),
  ]));
  assert.deepEqual(p, [
    "item c: covered needs test evidence naming the tests",
    "item b: blocked needs a note saying why",
    "item h: needs_human needs a note saying why",
    "item s: skip needs a note saying why",
  ]);
});

test("not_covered is required, and the schema version and ids are checked", () => {
  const run = makeRun([item("dup"), item("dup"), item("Bad Id")], { schema_version: 2 as 1 });
  delete (run as Partial<Run>).not_covered;
  const p = problems(run);
  assert.ok(p.includes("run: schema_version must be 1"));
  assert.ok(p.some((x) => x.startsWith("run: not_covered is required")));
  assert.ok(p.includes("item dup: id is used twice"));
  assert.ok(p.includes("item Bad Id: id must be lowercase letters, digits and dashes"));
});

test("an empty checklist is not a run yet", () => {
  assert.deepEqual(problems(makeRun([])), ["run: no items: the reviewer has not written the checklist yet"]);
});

test("evidence files must be inside the run folder and match their sha256", () => {
  const dir = runDirWith({ "evidence/a.png": "png" });
  const outside = mkdtempSync(join(tmpdir(), "vs-out-"));
  writeFileSync(join(outside, "x.png"), "x");
  symlinkSync(join(outside, "x.png"), join(dir, "evidence/link.png"));
  const sha = sha256File(join(dir, "evidence/a.png"));
  const shot = (path: string, sha256 = sha) => ev("screenshot", { path, sha256 });
  const p = problems(makeRun([
    item("ok", { status: "fail", evidence: [shot("evidence/a.png")] }),
    item("abs", { status: "fail", evidence: [shot(join(outside, "x.png"))] }),
    item("up", { status: "fail", evidence: [shot("../x.png")] }),
    item("link", { status: "fail", evidence: [shot("evidence/link.png")] }),
    item("changed", { status: "fail", evidence: [shot("evidence/a.png", "0".repeat(64))] }),
    item("gone", { status: "fail", evidence: [shot("evidence/missing.png")] }),
    item("nohash", { status: "fail", evidence: [ev("screenshot", { path: "evidence/a.png" })] }),
  ]), dir);
  assert.deepEqual(p.map((x) => x.split(":")[0]), [
    "item abs evidence 1",
    "item up evidence 1",
    "item link evidence 1",
    "item changed evidence 1",
    "item gone evidence 1",
    "item nohash evidence 1",
  ]);
  assert.match(p[3], /changed after it was recorded/);
  assert.match(p[4], /is missing/);
});

test("evidence needs an origin, a commit, and no secrets", () => {
  const p = problems(makeRun([
    item("a", { status: "fail", evidence: [ev("http", { origin: "robot" as "verifier", commit: "nope" })] }),
    item("b", { status: "fail", evidence: [ev("http", { text: "Authorization: Bearer abcdefghijkl" })] }),
  ]));
  assert.ok(p.some((x) => x.startsWith("item a evidence 1: origin must be")));
  assert.ok(p.some((x) => x.startsWith("item a evidence 1: commit must be")));
  assert.ok(p.some((x) => x.startsWith("item b evidence 1: text holds what looks like a secret")));
});

test("command evidence must carry the command and its exit code", () => {
  const p = problems(makeRun([item("a", { status: "fail", evidence: [ev("command")] })]));
  assert.match(p[0], /command evidence needs command and exit_code/);
});

test("commit marks: evidence from an older commit or a dirty tree", () => {
  assert.deepEqual(commitMark(item("a", { evidence: [ev("http")] }), C1), { dirty: false });
  assert.deepEqual(commitMark(item("a", { evidence: [ev("http")] }), C1.slice(0, 7)), { dirty: false });
  assert.deepEqual(commitMark(item("a", { evidence: [ev("http", { dirty: true })] }), C2), { olderCommit: "1111111", dirty: true });
});

test("the page shows found items, older-commit marks and one-context runs", () => {
  const run = makeRun(
    [item("f", { origin: "found-in-review", status: "fail", note: "null deref", evidence: [ev("code")] })],
    { roles: { separate: false } },
  );
  const list = runToChecklist(run, "/run", C2);
  assert.equal(list.sections[0].items[0].text, "**Found in review:** Check f");
  assert.equal(list.sections[0].items[0].agent?.note, "null deref (checked on 1111111)");
  assert.match(list.intro.join(" "), /Roles run in one context/);
  assert.deepEqual(list.notCovered, ["Copy on the empty state"]);
  const html = renderHtml(list);
  assert.match(html, /Found in review:<\/strong> Check f/);
  // Not covered is a collapsed list, one bullet per check, with its count.
  assert.match(html, /<details class="not-covered">\s*<summary>Not covered \(lower risk\) <span class="count">1<\/span>.*<\/summary>\s*<ul class="coverable"><li data-cover=[^>]*>[\s\S]*?<span>Copy on the empty state<\/span>/);
  assert.doesNotMatch(html, /<details class="not-covered" open/);
  assert.match(renderHtml({ ...list, notCovered: [] }), /Not covered \(lower risk\):<\/strong> none listed by the reviewer\./);
  assert.doesNotMatch(renderHtml({ ...list, notCovered: undefined }), /Not covered/);
});

test("report: a person's mark wins, counts come from the data, every section is there", () => {
  const run = makeRun([
    item("p", { status: "pass", evidence: [ev("http")] }),
    item("f", { status: "fail", evidence: [ev("http")] }),
    item("h", { status: "needs_human", note: "phone layout" }),
    item("h2", { status: "needs_human", note: "dark mode" }),
    item("s", { status: "skip", note: "later" }),
    item("x"),
  ], { not_covered: [] });
  const state = { "0.2": { done: true }, "0.3": { problem: true, note: "text overlaps" } };
  const rep = buildReport(run, state, C1, false);
  assert.deepEqual(
    { ...rep.counts },
    { failed: 2, needs_person: 1, passed: 2, skipped: 1, not_covered: 0, total: 6, person_checked: 2 },
  );
  const md = reportMarkdown(rep);
  for (const h of ["### Failed (2)", "### Needs a person (1)", "### Passed (2)", "### Not covered (lower risk) (0)", "### Skipped (1)"]) {
    assert.ok(md.includes(h), h);
  }
  assert.match(md, /_None: the reviewer listed no lower-risk checks/);
  assert.match(md, /> Person: text overlaps/);
  assert.match(md, /person: checked; verifier: needs a person/);
  assert.match(md, /\*\*2 failed · 1 need a person · 2 passed · 1 skipped\*\* · 0 not covered · 2 decided by a person/);
});

test("report: marks the page filled in from the verifier's status are not the person's", () => {
  const run = makeRun([item("p", { status: "pass", evidence: [ev("http")] }), item("f", { status: "fail", evidence: [ev("http")] })]);
  const rep = buildReport(run, { "0.0": { done: true, seeded: true }, "0.1": { problem: true, seeded: true, note: "confirmed" } }, C1, false);
  assert.equal(rep.counts.person_checked, 0);
  assert.deepEqual(rep.items.map((i) => i.decidedBy), ["verifier: pass", "verifier: fail"]);
  assert.equal(rep.items[1].personNote, "confirmed");
});

test("report: one-context runs, dirty runs and a moved HEAD are stated", () => {
  const run = makeRun([item("p", { status: "pass", evidence: [ev("http")] })], { roles: { separate: false }, dirty: true });
  const md = reportMarkdown(buildReport(run, {}, C2, true));
  assert.match(md, /`1111111` with uncommitted changes/);
  assert.match(md, /HEAD is now `2222222` \(dirty\)/);
  assert.match(md, /Roles run in one context/);
  assert.match(md, /checked on 1111111/);
});

test("report: uploaded evidence is linked", () => {
  const run = makeRun([item("p", { status: "fail", evidence: [ev("screenshot", { path: "evidence/a.png", sha256: "0".repeat(64) })] })]);
  const md = reportMarkdown(buildReport(run, {}, C1, false), (p) => `https://x/${p}`);
  assert.match(md, /\[screenshot: screenshot evidence\]\(https:\/\/x\/evidence\/a\.png\)/);
});

test("runFolderName", () => {
  assert.equal(runFolderName("feat/Lock Toggle", C1), "feat-lock-toggle-1111111");
  assert.equal(runFolderName("///", C1), "detached-1111111");
});

test("a run's steps are instructions under the check, not checkboxes or progress blocks", () => {
  const run = makeRun([item("t", { steps: ["Open e2e_1", "Turn **Lock** off"], status: "pass", evidence: [ev("http")] })]);
  const list = runToChecklist(run, "/run", C1);
  assert.deepEqual(list.sections[0].items[0].children, []);
  const html = renderHtml(list);
  assert.match(html, /<ol class="how"><li><button type="button" class="step"[^>]*>1<\/button><span>Open e2e_1<\/span><\/li><li><button type="button" class="step"[^>]*>2<\/button><span>Turn <strong>Lock<\/strong> off<\/span><\/li><\/ol>/);
  assert.equal((html.match(/<li data-id=/g) ?? []).length, 1, "one checkbox: the check itself");
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 1);
});

test("paths, carried, since and retired are checked for shape", () => {
  const ok = makeRun([item("a", { paths: ["src/a.ts", "src/b/**"] })], { since: "v0.24.0", retired: [{ id: "old", text: "Old check", reason: "feature removed" }] });
  assert.deepEqual(validateRun(ok, { dir: runDirWith(), files: false }), []);
  const bad = makeRun([item("a", { paths: [""] as any, carried: { run: "", branch: "x", commit: "nope" } as any })], { since: "" as any, retired: [{ id: "x" }] as any });
  const p = validateRun(bad, { dir: runDirWith(), files: false });
  assert.ok(p.some((x) => x.startsWith("item a: paths must be")));
  assert.ok(p.some((x) => x.startsWith("item a: carried")));
  assert.ok(p.some((x) => x.startsWith("run: since")));
  assert.ok(p.some((x) => x.startsWith("run: retired")));
});

test("a person's tick is not evidence, on a carried item in a release run either", () => {
  const tick = { kind: "person", origin: "person", summary: "Ticked done by a person", commit: C1 } as unknown as Evidence;
  const carried = makeRun([item("a", { status: "needs_human", note: "looks", evidence: [tick], paths: ["a"], carried: { run: "f-1111111", branch: "f", commit: C1 } })], { since: "v1" });
  assert.ok(validateRun(carried, { dir: runDirWith(), files: false }).some((x) => x.startsWith("item a evidence 1: kind must be one of")));
  const asOrigin = makeRun([item("a", { evidence: [ev("http", { origin: "person" as Evidence["origin"] })] })]);
  assert.ok(validateRun(asOrigin, { dir: runDirWith(), files: false }).some((x) => x.startsWith("item a evidence 1: origin must be one of")));
});

const carriedFrom = { run: "f-1111111", branch: "f", pr: 7, commit: C1 };

test("report: carried passes get their own section and summary", () => {
  const run = makeRun([item("c", { status: "pass", evidence: [ev("http")], paths: ["a"], carried: carriedFrom })], { since: "v1" });
  const rep = buildReport(run, {}, C1, false);
  assert.equal(rep.items[0].bucket, "carried");
  assert.equal(rep.counts.carried, 1);
  assert.equal(rep.counts.passed, 0);
  const md = reportMarkdown(rep);
  assert.match(md, /\*\*0 failed · 0 need a person · 1 passed \(1 carried over\) · 0 skipped\*\*/);
  assert.ok(md.indexOf("### Passed (0)") < md.indexOf("### Carried over (1)"));
  assert.match(md, /passed on `1111111` \(PR #7\)/);
  // A seeded page mark is not the person's.
  assert.equal(buildReport(run, { "0.0": { done: true, seeded: true } }, C1, false).items[0].bucket, "carried");
  // No carried items: wording unchanged, and a run without `since` has no such section.
  assert.doesNotMatch(reportMarkdown(buildReport(makeRun([item("p", { status: "pass", evidence: [ev("http")] })]), {}, C1, false)), /carried|Carried/);
});

test("report: a carried covered check still needs a person", () => {
  const run = makeRun([item("c", { status: "covered", paths: ["a"], carried: carriedFrom })], { since: "v1" });
  const rep = buildReport(run, {}, C1, false);
  assert.equal(rep.items[0].bucket, "needs_person");
  assert.equal(rep.counts.passed, 0);
  assert.match(reportMarkdown(rep), /carried over from PR #7/);
});

test("report: retired checks are listed only when there are some", () => {
  const run = makeRun([], { since: "v1", retired: [{ id: "old", text: "Old check", reason: "feature removed" }] });
  const md = reportMarkdown(buildReport(run, {}, C1, false));
  assert.match(md, /### Retired \(1\)\n\n- Old check: feature removed/);
  assert.doesNotMatch(reportMarkdown(buildReport(makeRun([]), {}, C1, false)), /Retired/);
});

test("page: carried badge, started ticks and the retired list", () => {
  const run = makeRun([
    item("c", { status: "pass", evidence: [ev("http")], paths: ["a"], carried: carriedFrom }),
    item("t", { status: "pass", evidence: [ev("http")], paths: ["a"], carried: { ...carriedFrom, pr: undefined, branch: "feat/x" } }),
    item("n", { status: "covered", paths: ["a"], carried: carriedFrom }),
  ], { since: "v1", retired: [{ id: "old", text: "Old check", reason: "feature removed" }] });
  const list = runToChecklist(run, "/run", C1);
  const [c, t, n] = list.sections[0].items.map((i) => i.agent!);
  assert.equal(c.carried, "Carried over from PR #7");
  assert.equal(t.carried, "Carried over from feat/x");
  assert.ok(c.startDone && t.startDone && !n.startDone);
  assert.deepEqual(list.retired, [{ text: "Old check", reason: "feature removed" }]);
  const html = renderHtml(list);
  assert.match(html, /<span class="badge badge-carried">Carried over from PR #7<\/span>/);
  assert.equal(html.match(/data-start-done="1"/g)?.length, 2);
  assert.match(html, /<details class="retired">\s*<summary>Retired checks <span class="count">1<\/span><\/summary>\s*<ul><li>Old check: feature removed<\/li><\/ul>/);
  assert.doesNotMatch(html, /<details class="retired" open/);
  assert.doesNotMatch(renderHtml(runToChecklist(makeRun([]), "/run", C1)), /class="retired"/);
});

// ---- final review fixes ----

test("carried is refused on a run without since", () => {
  const carried = { run: "f-1111111", branch: "f", commit: C1 };
  const run = makeRun([item("a", { status: "pass", evidence: [ev("http")], paths: ["a"], carried })]);
  assert.ok(validateRun(run, { dir: runDirWith(), files: false }).includes("item a: carried is only valid in a release run (one started with `init --since`)"));
  assert.deepEqual(validateRun({ ...run, since: "v1" }, { dir: runDirWith(), files: false }), []);
});

test("report: Carried over is listed whenever something is carried, since or not", () => {
  const run = makeRun([item("c", { status: "pass", evidence: [ev("http")], paths: ["a"], carried: carriedFrom })]);
  const md = reportMarkdown(buildReport(run, {}, C1, false));
  assert.match(md, /1 passed \(1 carried over\)/);
  assert.match(md, /### Carried over \(1\)\n\n- Check c/);
});

test("report: a retired check's merged_into is redacted", () => {
  const secret = "ghp_" + "a".repeat(36);
  const run = makeRun([item("a")], { since: "v1", retired: [{ id: "old", text: "Old check", reason: "merged", merged_into: `new-${secret}` }] });
  const md = reportMarkdown(buildReport(run, {}, C1, false));
  assert.ok(!md.includes(secret));
  assert.match(md, /- Old check: merged \(merged into new-\[redacted\]\)/);
});

test("the page's storage key is the run folder's absolute path and the run's start; the port follows the path alone", () => {
  const run = makeRun([item("a")]);
  const dir = "/work/app/.vibe-sanity/runs/main-abc1234";
  const list = runToChecklist(run, dir, C1);
  assert.equal(list.key, `${dir}#2026-12-21T00:00:00Z`);
  assert.equal(list.home, dir);
  assert.equal(runToChecklist(run, "relative/run", C1).home, join(process.cwd(), "relative/run"));
  // A run folder made again at the same path is another run: its browser copy must not come back.
  const again = runToChecklist(makeRun([item("a")], { created_at: "2026-12-22T09:00:00Z" }), dir, C1);
  assert.notEqual(again.key, list.key);
  assert.equal(again.home, list.home);
  const html = renderHtml(runToChecklist(run, "/work/x/run", C1), { served: true });
  assert.ok(html.includes(`const KEY = 'vibe-sanity:' + "/work/x/run#2026-12-21T00:00:00Z";`));
  assert.notEqual(renderHtml(again, { served: true }).match(/const KEY = .*;/)![0], renderHtml(list, { served: true }).match(/const KEY = .*;/)![0]);
});
// ---- after release ----

test("after_release needs a note saying why, and no evidence", () => {
  assert.deepEqual(problems(makeRun([item("u", { status: "after_release" })])), ["item u: after_release needs a note saying why"]);
  assert.deepEqual(problems(makeRun([item("u", { status: "after_release", note: "reads the live latest.json" })])), []);
});

test("report: after-release checks get their own bucket, section and summary; a person's mark still wins", () => {
  const run = makeRun([
    item("p", { status: "pass", evidence: [ev("http")] }),
    item("u1", { status: "after_release", note: "updater reads the live latest.json" }),
    item("u2", { status: "after_release", note: "public download links" }),
    item("u3", { status: "after_release", note: "store listing" }),
    item("u4", { status: "after_release", note: "release notes page" }),
    item("u5", { status: "after_release", note: "homebrew cask" }),
  ]);
  const state = { "0.2": { done: true }, "0.3": { problem: true }, "0.4": { skipped: true } };
  const rep = buildReport(run, state, C1, false);
  assert.deepEqual(
    { ...rep.counts },
    { failed: 1, needs_person: 0, passed: 2, skipped: 1, after_release: 2, not_covered: 1, total: 6, person_checked: 3 },
  );
  assert.equal(rep.items[1].decidedBy, "verifier: after_release");
  const md = reportMarkdown(rep);
  assert.match(md, /\*\*1 failed · 0 need a person · 2 passed · 1 skipped · 2 after release\*\* · 1 not covered/);
  const at = md.indexOf("### After release (2)");
  assert.ok(at > md.indexOf("### Passed") && at < md.indexOf("### Not covered"), md);
  assert.ok(md.includes("### After release (2)\n\n_Can only be checked once the release is public. Tick them on the page after publishing (serve this run again), then run report._\n\n- Check u1"), md);
  assert.match(md, /- Check u1\n  _after release_\n  updater reads the live latest.json/);
});

test("report: no after-release count or section when there are none", () => {
  const rep = buildReport(makeRun([item("p", { status: "pass", evidence: [ev("http")] })]), {}, C1, false);
  assert.equal("after_release" in rep.counts, false);
  assert.doesNotMatch(reportMarkdown(rep), /after release|After release/);
});

test("page: an after-release check has its own badge, strip segment and tally entry", () => {
  const list = runToChecklist(makeRun([item("u", { status: "after_release", note: "live latest.json" })]), "/run", C1);
  assert.equal(list.sections[0].items[0].agent?.status, "after_release");
  const html = renderHtml(list, { served: true });
  assert.match(html, /<div class="agent agent-after_release"><span class="badge">After release<\/span>/);
  assert.ok(html.includes(".agent-after_release {"));
  assert.ok(html.includes(".strip button.after-release {"));
  assert.ok(html.includes("'after release'"));
  assert.ok(html.includes("li.dataset.agent === 'after_release'"));
});

// ---- page header and report: repo and run details ----

test("page: a meta line above the title with the repo, branch, commit, date and since; the tab names the repo", () => {
  const run = makeRun([item("a")], { since: "v1.0", dirty: true });
  const list = runToChecklist(run, "/run", C1, { repo: "wid<get>" });
  assert.deepEqual(list.meta, ["wid<get>", "branch feature", "1111111 + uncommitted changes", "2026-12-21", "since v1.0"]);
  const html = renderHtml(list);
  assert.ok(html.includes('<p class="meta">wid&lt;get&gt;<span aria-hidden="true"> / </span>branch feature<span aria-hidden="true"> / </span>1111111 + uncommitted changes<span aria-hidden="true"> / </span>2026-12-21<span aria-hidden="true"> / </span>since v1.0</p>'), "meta line");
  assert.ok(html.includes("<title>PR 7 · wid&lt;get&gt;</title>"));
  assert.ok(html.includes(".meta {"));
});

test("page: the meta line names the PR in place of the branch, and the round after the first", () => {
  const list = runToChecklist(makeRun([item("a")], { rounds: 2 }), "/run", C1, { repo: "widget", pr: 12 });
  assert.deepEqual(list.meta, ["widget", "PR 12", "1111111", "2026-12-21", "round 2"]);
});

test("page: without a repo, the meta line has the rest and the tab is the title", () => {
  const list = runToChecklist(makeRun([item("a")]), "/run", C1);
  assert.deepEqual(list.meta, ["branch feature", "1111111", "2026-12-21"]);
  const html = renderHtml(list);
  assert.ok(html.includes("<title>PR 7</title>"));
  assert.equal(renderHtml({ ...list, meta: undefined }).includes('<p class="meta">'), false);
});

test("report: names the repo when it is known", () => {
  const run = makeRun([item("p", { status: "pass", evidence: [ev("http")] })]);
  assert.match(reportMarkdown(buildReport(run, {}, C1, false, { repo: "widget" })), /^Run on `1111111` \(branch `feature`\) in widget\. /m);
  assert.match(reportMarkdown(buildReport(run, {}, C1, false)), /^Run on `1111111` \(branch `feature`\)\. /m);
});

test("docs: SKILL.md names every run status, and the README the after-release checks and how serve keeps work", async () => {
  const { readFileSync } = await import("node:fs");
  const { STATUSES } = await import("./run.ts");
  const skill = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
  for (const s of STATUSES) assert.ok(skill.includes(`\`${s}\``), `SKILL.md names ${s}`);
  const readme = readFileSync(new URL("../../../../../README.md", import.meta.url), "utf8");
  assert.match(readme, /`after_release`/);
  assert.match(readme, /same URL/);
});

// ---- page state keyed by item id ----

test("report: a tick on an item stays on it when an item is inserted before it", () => {
  const state = { b: { done: true, note: "looked fine" } };
  const before = buildReport(makeRun([item("a"), item("b")]), state, C1, false);
  const after = buildReport(makeRun([item("a"), item("new"), item("b")]), state, C1, false);
  for (const rep of [before, after]) {
    const b = rep.items.find((i) => i.item.id === "b")!;
    assert.equal(b.bucket, "passed");
    assert.equal(b.personNote, "looked fine");
    assert.equal(rep.counts.passed, 1);
  }
  assert.equal(after.items.find((i) => i.item.id === "new")!.bucket, "needs_person");
});

test("pageStateForRun: positional state maps to item ids through the run; unresolved keys drop", async () => {
  const { pageStateForRun } = await import("./run.ts");
  const run = makeRun([item("a"), item("b")], { sections: [{ heading: "One", items: [item("a"), item("b")] }, { heading: "Two", items: [item("c")] }] });
  assert.deepEqual(
    pageStateForRun(run, { "0.1": { done: true }, "1.0": { note: "n" }, "0.7": { done: true }, "3.0": { done: true } }),
    { b: { done: true }, c: { note: "n" } },
  );
  // Already keyed by id: unchanged.
  assert.deepEqual(pageStateForRun(run, { b: { done: true } }), { b: { done: true } });
  // An id that looks positional is an id: never migrated.
  const digits = makeRun([item("0"), item("1")]);
  assert.deepEqual(pageStateForRun(digits, { "0": { done: true }, "0.1": { done: true } }), { "0": { done: true }, "0.1": { done: true } });
  assert.deepEqual(pageStateForRun(digits, {}), {});
});

test("page: a run's items are keyed by id; a markdown checklist's by position", () => {
  const list = runToChecklist(makeRun([item("lock-route"), item("b")]), "/run", C1);
  assert.equal(list.sections[0].items[0].id, "lock-route");
  const html = renderHtml(list, { served: true });
  assert.ok(html.includes('data-id="lock-route"'));
  assert.ok(html.includes('data-id="b"'));
  assert.ok(!html.includes('data-id="0.0"'));
  // The browser's unsaved copy is replayed whatever the keys are.
  assert.ok(html.includes("KEY + ':unsaved'"));
});

test("master fields validate", () => {
  const ok = makeRun([item("m", { origin: "master", repo: "app", uses: ["login"] }), item("r", { master_candidate: { area: "Login", reason: "new flow" } })], {
    master: { path: "/m.md", sha256: "ab", app: "App", ids: ["m"], repo: "app", repos: { app: { dir: "/a", commit: C1, dirty: false }, api: {} } },
    master_ref: { path: "/m.md" },
    promoted: ["x"],
    retired: [{ id: "o", text: "t", reason: "r", steps: ["s"], surface: "ui", risk: "low", paths: ["a/**"] }],
  });
  assert.deepEqual(validateRun(ok, { dir: runDirWith(), files: false }), []);
  const bad = makeRun([item("m", { origin: "master", master_candidate: { reason: "x" } as any, carried: { run: "r", branch: "b", commit: C1 } })]);
  const p = validateRun(bad, { dir: runDirWith(), files: false });
  assert.ok(p.some((x) => x.startsWith("item m: master_candidate")));
  assert.ok(p.includes("item m: a master item is never carried; it always runs fresh in this run"));
  // A master item is in the master file already: it can't be a candidate.
  const cand = makeRun([item("m", { origin: "master", master_candidate: { area: "A", reason: "x" } })]);
  assert.ok(validateRun(cand, { dir: runDirWith(), files: false }).includes("item m: master_candidate is only for the run's own items; a master item is in the master file already"));
});

test("a run holding only master items is not reviewed yet; a retired item counts as reviewed", () => {
  const master = { path: "/m.md", sha256: "ab", app: "App", ids: ["m"], repo: "app", repos: { app: {} } };
  const only = makeRun([item("m", { origin: "master" })], { master });
  assert.deepEqual(problems(only), ["run: no items: the reviewer has not written the checklist yet"]);
  const retired = makeRun([item("m", { origin: "master" })], { master, retired: [{ id: "o", text: "t", reason: "same as m", merged_into: "m" }] });
  assert.deepEqual(problems(retired), []);
  assert.deepEqual(problems(makeRun([item("m", { origin: "master" }), item("r")], { master })), []);
});

test("the page and report label master items", () => {
  const run = makeRun([item("m", { origin: "master" })]);
  assert.match(runToChecklist(run, "/run", C1).sections[0].items[0].text, /^\*\*Master:\*\*/);
  assert.match(reportMarkdown(buildReport(run, {}, C1, false)), /^- \*\*Master:\*\*/m);
});

test("retired fields validate like item fields", () => {
  const retired = [{ id: "o", text: "t", reason: "r", steps: [""], surface: "web", risk: "huge", paths: "a/**" }];
  const p = validateRun(makeRun([], { since: "v1", retired: retired as any }), { dir: runDirWith(), files: false });
  assert.ok(p.includes("retired o: steps must be a list of text"));
  assert.ok(p.some((x) => x.startsWith("retired o: surface must be one of")));
  assert.ok(p.includes("retired o: risk must be high, medium or low"));
  assert.ok(p.includes("retired o: paths must be a list of git pathspecs (non-empty text)"));
});

const master = (repos: NonNullable<Run["master"]>["repos"]): Run["master"] => ({
  path: "/a/vibe-sanity.master.json",
  sha256: "abcdef0123456789".repeat(4),
  app: "Acme",
  ids: ["m1", "m2", "m3"],
  repo: "web",
  repos,
});

const masterItem = (id: string, extra: Partial<RunItem> = {}) => item(id, { origin: "master", ...extra });

test("report counts master items and names repo commits", () => {
  const run = makeRun([
    item("a", { status: "pass", evidence: [ev("http")] }),
    masterItem("m1", { status: "pass", evidence: [ev("http")] }),
    masterItem("m2", { status: "fail", evidence: [ev("http")] }),
    masterItem("m3"),
  ], { master: master({ web: { dir: "/w", commit: C1, dirty: false }, api: {} }) });
  const md = reportMarkdown(buildReport(run, {}, C1, false));
  assert.ok(md.includes("Master checklist (Acme): 1 of 3 passed, 1 failed, 1 need a person."), md);
  // Never the absolute path: share posts this on the PR.
  assert.ok(md.includes("Master file `vibe-sanity.master.json` (sha256 `abcdef012345`); repos: web `1111111`, api unknown"), md);
  assert.ok(!md.includes("/a/"), md);
  const at = (root: string) => reportMarkdown(buildReport(run, {}, C1, false, { root }));
  assert.ok(at("/").includes("Master file `a/vibe-sanity.master.json`"), "relative inside the repo");
  assert.ok(at("/b").includes("Master file `vibe-sanity.master.json`"), "name only outside it");
  assert.ok(!at("/b").includes("/a/"));
  assert.ok(md.indexOf("Master checklist (Acme)") > md.indexOf("not covered"), "after the bold summary");
  assert.ok(!md.includes("starting set is missing"));
  assert.ok(reportMarkdown(buildReport(run, {}, C1, false, { startMissing: true })).includes("starting set is missing"));
  const dirty = makeRun([masterItem("m1")], { master: master({ web: { dir: "/w", commit: C2, dirty: true } }) });
  assert.ok(reportMarkdown(buildReport(dirty, {}, C1, false)).includes("web `2222222` (dirty)"));
  assert.ok(!reportMarkdown(buildReport(makeRun([item("a")]), {}, C1, false)).includes("Master checklist"));
});

test("a person's tick on a blocked master item needs a person", () => {
  const run = makeRun([masterItem("m1", { repo: "api" })], { master: master({ web: {}, api: {} }) });
  const blocked = (it: RunItem) => blockedReasons(run, it, "/nonexistent");
  const rep = buildReport(run, { m1: { done: true } }, C1, false, { blocked });
  assert.equal(rep.items[0].bucket, "needs_person");
  assert.equal(rep.items[0].decidedBy, "person: checked, but repo api unknown");
  assert.equal(rep.counts.person_checked, 0);
  assert.ok(reportMarkdown(rep).includes("person: checked, but repo api unknown; verifier: not run"));
  // A problem or a skip is the person's to say, blocked or not.
  assert.equal(buildReport(run, { m1: { problem: true } }, C1, false, { blocked }).items[0].bucket, "failed");
});

test("a verifier pass whose repo moved since is not reported as passed", () => {
  const run = makeRun([masterItem("m1", { status: "pass", evidence: [ev("http")] })], { master: master({ web: {} }) });
  const rep = buildReport(run, {}, C1, false, { blocked: () => ["web moved from 1111111 to 2222222"] });
  assert.equal(rep.items[0].bucket, "needs_person");
  assert.equal(rep.items[0].decidedBy, "verifier: pass, but repo web moved from 1111111 to 2222222");
});

test("an unticked or note-only state on a held pass is not reported as checked", () => {
  const run = makeRun([masterItem("m1", { status: "pass", evidence: [ev("http")] })], { master: master({ web: {} }) });
  for (const m1 of [{ done: false }, { note: "hm" }]) {
    const rep = buildReport(run, { m1 }, C1, false, { blocked: () => ["web unknown"] });
    assert.equal(rep.items[0].decidedBy, "verifier: pass, but repo web unknown");
  }
});

test("promotion ticks don't change the report", () => {
  const run = makeRun([item("x", { status: "pass", evidence: [ev("http")] })]);
  const state = { "promote:x": { done: true } };
  assert.deepEqual(buildReport(run, state, C1, false).counts, buildReport(run, {}, C1, false).counts);
  // Kept in the state, which promotion reads, and no bar to reading an old positional one.
  assert.deepEqual(pageStateForRun(run, state), state);
  assert.deepEqual(pageStateForRun(run, { "0.0": { done: true }, ...state }), { x: { done: true }, ...state });
});

test("runToChecklist lists candidates not yet promoted, when there is a master file", () => {
  const cand = { area: "Login", reason: "every release" };
  const items = [item("x", { master_candidate: cand }), item("y", { master_candidate: cand }), item("z")];
  const list = (extra: Partial<Run>) => runToChecklist(makeRun(items, extra), "/r", C1).promote;
  assert.deepEqual(list({ master_ref: { path: "/m.json" }, promoted: ["y"] }), [{ id: "x", text: "Check x", ...cand }]);
  assert.equal(list({ master: master({}) })?.length, 2);
  assert.equal(list({}), undefined);
});

// ---- Not covered entries a person asked for ----

test("coverRequests lists marked entries still in not_covered, in its order, with one-line notes", () => {
  const run = makeRun([], { not_covered: ["A", "B"] });
  assert.deepEqual(
    coverRequests(run, { [coverKey("B")]: { done: true, note: "x\ny" }, [coverKey("gone")]: { done: true } }),
    [{ text: "B", note: "x y" }],
  );
  assert.deepEqual(coverRequests(run, { [coverKey("B")]: { done: true }, [coverKey("A")]: { done: true, note: " " } }), [{ text: "A" }, { text: "B" }]);
  assert.deepEqual(coverRequests(run, { [coverKey("A")]: { done: false, note: "x" } }), []);
});

test("an old positional state keeps its cover marks when it is mapped", () => {
  const run = makeRun([item("x")]);
  const cover = { [coverKey("A")]: { done: true } };
  assert.deepEqual(pageStateForRun(run, { "0.0": { done: true }, ...cover }), { x: { done: true }, ...cover });
});

test("the report lists requested entries apart, redacted, and changes no count", () => {
  const run = makeRun([item("x")], { not_covered: ["A", "B"] });
  const secret = `ghp_${"a1B2".repeat(9)}`;
  const rep = buildReport(run, { [coverKey("B")]: { done: true, note: `use ${secret}\nplease` } }, C1, false);
  const none = buildReport(run, {}, C1, false);
  assert.deepEqual(rep.counts, none.counts);
  const md = reportMarkdown(rep);
  assert.match(md, /2 not covered \(1 requested\)/);
  assert.match(md, /### Requested, not covered yet \(1\)\n\n- B: use [^\n]* please\n\n### Not covered \(lower risk\) \(1\)\n\n- A\n/);
  assert.equal(md.includes(secret), false);
  assert.equal(reportMarkdown(none).includes("equested"), false);
});

test("with every entry requested, the report does not claim the reviewer listed none", () => {
  const run = makeRun([item("x")], { not_covered: ["A"] });
  const md = reportMarkdown(buildReport(run, { [coverKey("A")]: { done: true } }, C1, false));
  assert.match(md, /### Requested, not covered yet \(1\)/);
  assert.equal(md.includes("### Not covered (lower risk)"), false);
});

test("only a run's page offers to cover Not covered entries", () => {
  assert.equal(runToChecklist(makeRun([item("x")]), "/r", C1).coverable, true);
  const m = { schema_version: 1, app: "App", repos: [{ name: "web" }], areas: [], not_covered: ["A"] } as MasterFile;
  assert.equal(masterChecklist(m, { file: "f.json" }).coverable, undefined);
  assert.equal(draftChecklist(m, "/d.json").coverable, undefined);
});

test("a requested entry's note is redacted line by line before it becomes one line", () => {
  const run = makeRun([], { not_covered: ["A"] });
  const note = (text: string) => coverRequests(run, { [coverKey("A")]: { done: true, note: text } })[0].note ?? "";
  assert.equal(note("Send it with\nX-Auth-Token: s3cr3tvalue99").includes("s3cr3tvalue99"), false);
  const cookie = note("Use this:\nCookie: sid=abc\nthen check dark mode at 400px");
  assert.equal(cookie.includes("sid=abc"), false);
  assert.match(cookie, /then check dark mode at 400px$/);
});

test("the report keeps a requested note's text after a line with a secret", () => {
  const run = makeRun([item("x")], { not_covered: ["A"] });
  const note = "Use this:\nCookie: sid=abc\nthen check dark mode at 400px";
  const md = reportMarkdown(buildReport(run, { [coverKey("A")]: { done: true, note } }, C1, false));
  assert.match(md, /^- A: Use this: .*then check dark mode at 400px$/m);
  assert.equal(md.includes("sid=abc"), false);
});
