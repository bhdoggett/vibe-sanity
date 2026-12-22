import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { carryDecision, checkCarried, newestResult } from "./carry.ts";
import { LocalHistoryStore } from "./history.ts";
import type { ReleaseStart, StartCheck } from "./history.ts";
import type { Evidence, Run, RunItem } from "./run.ts";

function sh(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFile(root: string, file: string, text: string): string {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), text);
  sh(root, "add", file);
  sh(root, "commit", "-q", "-m", file);
  return sh(root, "rev-parse", "HEAD");
}

/** A repo where A adds src/a.ts and src/b.ts, and HEAD later changes src/b.ts only. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "vs-carry-"));
  sh(root, "init", "-q", "-b", "main");
  commitFile(root, "src/a.ts", "a\n");
  const A = commitFile(root, "src/b.ts", "b\n");
  const head = commitFile(root, "src/b.ts", "b2\n");
  return { root, A, head };
}

const SHA = "ab".repeat(32);
const ev = (commit: string, extra: Partial<Evidence> = {}): Evidence => ({
  kind: "test",
  origin: "verifier",
  summary: "tests pass",
  sha256: SHA,
  commit,
  ...extra,
});
const person = (commit: string, dirty = false): Evidence => ({
  kind: "person",
  origin: "person",
  summary: "Ticked done by a person",
  commit,
  dirty,
});
const item = (id: string, extra: Partial<RunItem> = {}): RunItem => ({ id, text: `Check ${id}`, origin: "review", evidence: [], ...extra });

function makeRun(items: RunItem[], extra: Partial<Run> = {}): Run {
  return {
    schema_version: 1,
    title: "Run",
    branch: "f",
    commit: "1".repeat(40),
    dirty: false,
    created_at: "2026-12-21T00:00:00Z",
    roles: { separate: true },
    sections: [{ heading: "Core", items }],
    not_covered: [],
    ...extra,
  };
}

// ---- carryDecision ----

test("carryDecision: a pass with unchanged paths carries", () => {
  const { root, A, head } = repo();
  assert.deepEqual(carryDecision(item("a", { status: "pass", evidence: [ev(A)], paths: ["src/a.ts"] }), root, head), { carry: true });
});

test("carryDecision: covered with test evidence and person ticks carry", () => {
  const { root, A, head } = repo();
  assert.deepEqual(carryDecision(item("a", { status: "covered", evidence: [ev(A)], paths: ["src/a.ts"] }), root, head), { carry: true });
  assert.deepEqual(
    carryDecision(item("a", { status: "needs_human", evidence: [person(A)], paths: ["src/a.ts"] }), root, head),
    { carry: true },
  );
  assert.deepEqual(carryDecision(item("a", { evidence: [person(A)], paths: ["src/a.ts"] }), root, head), { carry: true });
  // A person's tick on an after-release check is a tick like any other.
  assert.deepEqual(
    carryDecision(item("a", { status: "after_release", note: "live only", evidence: [person(A)], paths: ["src/a.ts"] }), root, head),
    { carry: true },
  );
});

function refused(d: ReturnType<typeof carryDecision>, word: string) {
  assert.equal(d.carry, false);
  assert.ok(!d.carry && d.reason.includes(word), `reason ${!d.carry ? d.reason : ""} should include ${word}`);
}

test("carryDecision: everything else is run again", () => {
  const { root, A, head } = repo();
  const ok = { evidence: [ev(A)], paths: ["src/a.ts"] };
  refused(carryDecision(item("a", { status: "fail", ...ok }), root, head), "fail");
  refused(carryDecision(item("a", { status: "needs_human", ...ok }), root, head), "not passed");
  refused(carryDecision(item("a", { status: "blocked", ...ok }), root, head), "not passed");
  refused(carryDecision(item("a", { status: "skip", ...ok }), root, head), "not passed");
  refused(carryDecision(item("a", { status: "after_release", ...ok }), root, head), "not passed");
  refused(carryDecision(item("a", { ...ok }), root, head), "not passed");
  refused(carryDecision(item("a", { status: "fail", evidence: [ev(A), person(A)], paths: ["src/a.ts"] }), root, head), "fail");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A)] }), root, head), "no paths");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A)], paths: [] }), root, head), "no paths");
  refused(carryDecision(item("a", { status: "pass", evidence: [], paths: ["src/a.ts"] }), root, head), "no evidence");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A, { dirty: true })], paths: ["src/a.ts"] }), root, head), "uncommitted");
  refused(carryDecision(item("a", { status: "needs_human", evidence: [person(A, true)], paths: ["src/a.ts"] }), root, head), "uncommitted");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev("9".repeat(40))], paths: ["src/a.ts"] }), root, head), "commit");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A), ev("9".repeat(40))], paths: ["src/a.ts"] }), root, head), "commit");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A)], paths: ["src/b.ts"] }), root, head), "changed: src/b.ts");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A)], paths: ["src/typo.ts"] }), root, head), "paths match no files");
});

test("carryDecision: a change under the paths is named", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-carry-"));
  sh(root, "init", "-q", "-b", "main");
  const A = commitFile(root, "src/a.ts", "a\n");
  const head = commitFile(root, "src/a.ts", "a2\n");
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(A)], paths: ["src"] }), root, head), "changed: src/a.ts");
});

test("carryDecision: every evidence commit must pass, person evidence too", () => {
  const { root, A, head } = repo();
  const early = sh(root, "rev-parse", `${A}~1`); // only src/a.ts exists here
  // src/b.ts changed between A and HEAD, so a person tick on A for src/b.ts must not carry.
  refused(
    carryDecision(item("a", { status: "pass", evidence: [ev(head), person(A)], paths: ["src/b.ts"] }), root, head),
    "changed: src/b.ts",
  );
  // src/b.ts did not exist at `early`: the pathspec matches nothing there.
  refused(carryDecision(item("a", { status: "pass", evidence: [ev(head), ev(early)], paths: ["src/b.ts"] }), root, head), "paths match no files");
});

// ---- newestResult ----

test("newestResult: the newest snapshot with a result wins", () => {
  const s1 = { name: "f-1111111", run: makeRun([item("a", { status: "pass" })]) };
  const s2 = { name: "f-2222222", run: makeRun([item("a", { status: "fail" })]) };
  const r = newestResult([s1, s2], "a");
  assert.equal(r?.name, "f-2222222");
  assert.equal(r?.item.status, "fail");
});

test("newestResult: an item with no status and no tick is skipped", () => {
  const s1 = { name: "f-1111111", run: makeRun([item("a", { status: "pass" })]) };
  const s2 = { name: "f-2222222", run: makeRun([item("a"), item("b")]) };
  assert.equal(newestResult([s1, s2], "a")?.name, "f-1111111");
  assert.equal(newestResult([s1, s2], "b"), undefined);
  assert.equal(newestResult([s1, s2], "zzz"), undefined);
  const s3 = { name: "f-3333333", run: makeRun([item("a", { evidence: [person("1".repeat(40))] })]) };
  assert.equal(newestResult([s1, s2, s3], "a")?.name, "f-3333333");
});

// ---- checkCarried ----

const SOURCE = "f-aaaaaaa";
const RELEASE = "main-bbbbbbb";

/** A store with snapshot SOURCE holding `saved`, and a start for RELEASE listing `checks`. */
function storeWith(saved: RunItem[], checks: StartCheck[] | undefined, head: string) {
  const dir = mkdtempSync(join(tmpdir(), "vs-carry-store-"));
  const store = new LocalHistoryStore(dir);
  mkdirSync(join(dir, "runs", SOURCE), { recursive: true });
  writeFileSync(join(dir, "runs", SOURCE, "run.json"), JSON.stringify(makeRun(saved)));
  if (checks) store.writeStart(RELEASE, { since: "v1", head, checks } satisfies ReleaseStart);
  return store;
}

const startCheck = (id: string, extra: Partial<StartCheck> = {}): StartCheck => ({
  id,
  source_run: SOURCE,
  saved_id: id,
  text: `Check ${id}`,
  paths: ["src/a.ts"],
  carried: true,
  ...extra,
});

/** A good carried release item `a` and a matching snapshot item. */
function fixture() {
  const { root, A, head } = repo();
  const saved = item("a", { status: "pass", evidence: [ev(A)], paths: ["src/a.ts"], steps: ["open it"] });
  const carried = { run: SOURCE, branch: "f", commit: A };
  const rel = (extra: Partial<RunItem> = {}) => item("a", { ...structuredClone(saved), carried, ...extra });
  const release = (items: RunItem[], extra: Partial<Run> = {}) => makeRun(items, { branch: "main", commit: head, since: "v1", ...extra });
  return { root, A, head, saved, rel, release };
}

test("checkCarried: [] for a plain run with nothing carried and no start", () => {
  const { root, head } = fixture();
  const store = storeWith([], undefined, head);
  assert.deepEqual(checkCarried(makeRun([item("a")]), RELEASE, root, store), []);
});

test("checkCarried: carried without since is refused, even when it matches the store", () => {
  const { root, head, saved, rel } = fixture();
  const noStart = storeWith([saved], undefined, head);
  assert.deepEqual(checkCarried(makeRun([rel()], { branch: "main", commit: head }), RELEASE, root, noStart), [
    "item a: carried, but this run has no since: only a release run can carry a check; run it again",
  ]);
  const withStart = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  assert.deepEqual(checkCarried(makeRun([rel()], { branch: "main", commit: head }), RELEASE, root, withStart), [
    "item a: carried, but this run has no since: only a release run can carry a check; run it again",
  ]);
});

test("checkCarried: removing since from a release run still checks its starting set", () => {
  const { root, head, saved } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] }), startCheck("b", { carried: false })], head);
  assert.deepEqual(checkCarried(makeRun([item("a")], { branch: "main", commit: head }), RELEASE, root, store), [
    `check b from ${SOURCE} is missing: keep it or retire it with a reason`,
  ]);
});

test("checkCarried: all good gives no problems", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] }), startCheck("n", { carried: false })], head);
  assert.deepEqual(checkCarried(release([rel(), item("n")]), RELEASE, root, store), []);
});

test("checkCarried: no start in the store", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([saved], undefined, head);
  assert.deepEqual(checkCarried(release([rel(), item("n")]), RELEASE, root, store), [
    "item a: carried, but this release run's starting checks are not in the history store; run it again",
  ]);
});

test("checkCarried: a starting check cannot quietly disappear", () => {
  const { root, head, saved, rel, release } = fixture();
  const checks = [startCheck("a", { steps: ["open it"] }), startCheck("b", { carried: false }), startCheck("c", { carried: false })];
  const store = storeWith([saved], checks, head);
  const run = release([rel()], { retired: [{ id: "c", text: "Check c", reason: "feature removed" }] });
  assert.deepEqual(checkCarried(run, RELEASE, root, store), [
    `check b from ${SOURCE} is missing: keep it or retire it with a reason`,
  ]);
});

function oneProblem(problems: string[], ...words: string[]) {
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.ok(problems[0].startsWith("item a: "), problems[0]);
  for (const w of words) assert.ok(problems[0].includes(w), `${problems[0]} should include ${w}`);
}

test("checkCarried: the source snapshot must hold a carryable saved result", () => {
  const { root, head, saved, rel, release } = fixture();
  const sc = startCheck("a", { steps: ["open it"] });
  oneProblem(checkCarried(release([rel()]), RELEASE, root, storeWith([item("other")], [sc], head)), SOURCE);
  oneProblem(checkCarried(release([rel()]), RELEASE, root, storeWith([{ ...saved, status: "fail" }], [sc], head)), "fail");
  oneProblem(checkCarried(release([rel()]), RELEASE, root, storeWith([saved], [{ ...sc, source_run: "gone-1234567" }], head)), "gone-1234567");
});

test("checkCarried: a carried item must be in the start and carried there", () => {
  const { root, head, saved, rel, release } = fixture();
  oneProblem(checkCarried(release([rel()]), RELEASE, root, storeWith([saved], [], head)), "starting checks");
  oneProblem(
    checkCarried(release([rel()]), RELEASE, root, storeWith([saved], [startCheck("a", { steps: ["open it"], carried: false })], head)),
    "not carried",
  );
});

test("checkCarried: carried evidence must match the snapshot", () => {
  const { root, A, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  const check = (evidence: Evidence[]) => checkCarried(release([rel({ evidence })]), RELEASE, root, store);
  oneProblem(check([ev(A, { kind: "command" })]), "evidence");
  oneProblem(check([ev(head)]), "evidence");
  oneProblem(check([ev(A, { sha256: "cd".repeat(32) })]), "evidence");
  oneProblem(check([ev(A), ev(A)]), "evidence");
  oneProblem(check([person(A)]), "evidence");
});

test("checkCarried: a forged person-only pass is caught", () => {
  const { root, A, head, release } = fixture();
  const saved = item("a", { status: "needs_human", evidence: [person(A)], paths: ["src/a.ts"] });
  const store = storeWith([saved], [startCheck("a")], head);
  const carried = { run: SOURCE, branch: "f", commit: A };
  assert.deepEqual(checkCarried(release([{ ...structuredClone(saved), carried }]), RELEASE, root, store), []);
  oneProblem(checkCarried(release([{ ...structuredClone(saved), status: "pass", carried }]), RELEASE, root, store), "pass");
});

test("checkCarried: a carried status must be the saved one", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([{ ...saved, status: "covered" }], [startCheck("a", { steps: ["open it"] })], head);
  oneProblem(checkCarried(release([rel({ status: "pass" })]), RELEASE, root, store), "covered");
});

test("checkCarried: text and steps must not change; paths may widen, not narrow", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  const check = (extra: Partial<RunItem>) => checkCarried(release([rel(extra)]), RELEASE, root, store);
  oneProblem(check({ text: "Check a, easier" }), "text");
  oneProblem(check({ steps: ["open it", "and more"] }), "steps");
  oneProblem(check({ steps: undefined }), "steps");
  oneProblem(check({ paths: [] }), "src/a.ts");
  oneProblem(check({ paths: ["src/other.ts"] }), "src/a.ts");
  assert.deepEqual(check({ paths: ["src/a.ts", "docs"] }), []);
});

test("checkCarried: a change under widened paths is listed", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  oneProblem(checkCarried(release([rel({ paths: ["src/a.ts", "src/b.ts"] })]), RELEASE, root, store), "changed: src/b.ts");
});

test("checkCarried: a dirty flag cleared in the run does not help", () => {
  const { root, A, head, release } = fixture();
  const saved = item("a", { status: "pass", evidence: [ev(A, { dirty: true })], paths: ["src/a.ts"] });
  const store = storeWith([saved], [startCheck("a")], head);
  const run = release([item("a", { status: "pass", evidence: [ev(A)], paths: ["src/a.ts"], carried: { run: SOURCE, branch: "f", commit: A } })]);
  oneProblem(checkCarried(run, RELEASE, root, store), "uncommitted");
});

test("checkCarried: the saved id may differ from the release id", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([{ ...saved, id: "old-a" }], [startCheck("a", { saved_id: "old-a", steps: ["open it"] })], head);
  assert.deepEqual(checkCarried(release([rel()]), RELEASE, root, store), []);
});

// ---- review fixes ----

test("checkCarried: a run.commit that is not the start's head invalidates every carried item", () => {
  const { root, A, head, saved, rel, release } = fixture();
  const store = storeWith([saved, { ...saved, id: "b", paths: ["src/b.ts"] }], [startCheck("a", { steps: ["open it"] }), startCheck("b", { paths: ["src/b.ts"], steps: ["open it"] })], head);
  const b = rel({ id: "b", paths: ["src/b.ts"] });
  assert.deepEqual(checkCarried(release([rel(), b], { commit: A }), RELEASE, root, store), [
    "item a: the run's commit differs from the one the release run started on; run it again",
    "item b: the run's commit differs from the one the release run started on; run it again",
  ]);
});

test("checkCarried: a change after the release run started is caught at the repo's HEAD", () => {
  const { root, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  assert.deepEqual(checkCarried(release([rel()]), RELEASE, root, store), []);
  commitFile(root, "src/a.ts", "fixed in a later round\n");
  oneProblem(checkCarried(release([rel()]), RELEASE, root, store), "changed: src/a.ts");
});

test("checkCarried: an exclude pathspec cannot narrow the saved paths", () => {
  const { root, A, head, release } = fixture();
  const saved = item("a", { status: "pass", evidence: [ev(A)], paths: ["src"] });
  const store = storeWith([saved], [startCheck("a", { paths: ["src"] })], head);
  const carried = { run: SOURCE, branch: "f", commit: A };
  const run = release([{ ...structuredClone(saved), paths: ["src", ":!src/b.ts"], carried }]);
  oneProblem(checkCarried(run, RELEASE, root, store), "changed: src/b.ts");
});

test("checkCarried: the carried block must match the store", () => {
  const { root, A, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  const check = (carried: RunItem["carried"]) => checkCarried(release([rel({ carried })]), RELEASE, root, store);
  oneProblem(check({ run: "other-1234567", branch: "f", commit: A }), "other-1234567");
  oneProblem(check({ run: SOURCE, branch: "main", commit: A }), "branch");
  oneProblem(check({ run: SOURCE, branch: "f", commit: head }), "commit");
});

test("checkCarried: evidence origin is part of the match", () => {
  const { root, A, head, saved, rel, release } = fixture();
  const store = storeWith([saved], [startCheck("a", { steps: ["open it"] })], head);
  oneProblem(checkCarried(release([rel({ evidence: [ev(A, { origin: "person" })] })]), RELEASE, root, store), "evidence");
});
