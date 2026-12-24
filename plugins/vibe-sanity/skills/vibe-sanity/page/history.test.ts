import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dataRoot, LocalHistoryStore, storeFor } from "./history.ts";
import { repoId } from "./git.ts";
import { runFolderName, sha256File, validateRun } from "./run.ts";
import type { Run, RunItem } from "./run.ts";

const C1 = "1111111111111111111111111111111111111111";
const C2 = "2222222222222222222222222222222222222222";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "vs-history-"));
}

const item = (id: string, extra: Partial<RunItem> = {}): RunItem => ({ id, text: `Check ${id}`, origin: "review", evidence: [], ...extra });

function makeRun(items: RunItem[], extra: Partial<Run> = {}): Run {
  return {
    schema_version: 1,
    title: "PR",
    branch: "f",
    commit: C1,
    dirty: false,
    created_at: "2026-12-21T00:00:00Z",
    roles: { separate: true },
    sections: [{ heading: "Core", items }],
    not_covered: [],
    ...extra,
  };
}

/** A run folder with a gif for item `a` (passing when `status` is pass). */
function runFolder(run: Run, state: object = {}, files: Record<string, string> = {}): string {
  const dir = tmp();
  mkdirSync(join(dir, "evidence"));
  for (const [p, body] of Object.entries(files)) writeFileSync(join(dir, p), body);
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  writeFileSync(join(dir, "page-state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "report.md"), "# report");
  writeFileSync(join(dir, "checklist.md"), "# list");
  writeFileSync(join(dir, "page.html"), "<html>");
  return dir;
}

function passingA(dir: string, status: RunItem["status"] = "pass", commit = C1): RunItem {
  return item("a", {
    status,
    evidence: [{ kind: "recording", origin: "verifier", summary: "gif", path: "evidence/a.gif", sha256: sha256File(join(dir, "evidence/a.gif")), commit }],
  });
}

/** Builds a run folder whose item `a` has a recording. */
function runWithGif(extra: Partial<Run>, status: RunItem["status"] = "pass"): string {
  const dir = tmp();
  mkdirSync(join(dir, "evidence"));
  writeFileSync(join(dir, "evidence/a.gif"), `gif ${extra.commit}`);
  const run = makeRun([passingA(dir, status, extra.commit)], extra);
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  return dir;
}

test("dataRoot follows the env", () => {
  assert.equal(dataRoot({ VIBE_SANITY_DATA: "/x" }), "/x");
  assert.equal(dataRoot({ XDG_DATA_HOME: "/y" }), "/y/vibe-sanity");
  assert.equal(dataRoot({ HOME: "/h" }), "/h/.local/share/vibe-sanity");
});

test("storeFor puts the store under repos/<repo id>", () => {
  const root = tmp();
  const sh = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8" });
  sh("init", "-q", "-b", "main");
  sh("commit", "-q", "--allow-empty", "-m", "start");
  const data = tmp();
  const store = storeFor(root, { VIBE_SANITY_DATA: data });
  store.save(runWithGif({}));
  assert.ok(existsSync(join(data, "repos", repoId(root), "runs", runFolderName("f", C1), "run.json")));
});

test("save copies run, page state and evidence, not generated files; saving twice replaces", () => {
  const store = new LocalHistoryStore(tmp());
  const run = makeRun([item("a")]);
  const dir = runFolder(run, { "0.0": { note: "hi" } }, { "evidence/a.txt": "one" });
  store.save(dir);
  const snap = join(store["dir"], "runs", runFolderName("f", C1));
  for (const f of ["run.json", "page-state.json", "evidence/a.txt"]) assert.ok(existsSync(join(snap, f)), f);
  for (const f of ["report.md", "checklist.md", "page.html"]) assert.ok(!existsSync(join(snap, f)), f);
  rmEvidenceAndResave(dir, snap, store);
});

function rmEvidenceAndResave(dir: string, snap: string, store: LocalHistoryStore) {
  writeFileSync(join(dir, "evidence/b.txt"), "two");
  store.save(dir);
  assert.ok(existsSync(join(snap, "evidence/b.txt")));
  // a file gone from the run folder is gone from the snapshot
  writeFileSync(join(snap, "evidence/stale.txt"), "x");
  store.save(dir);
  assert.ok(!existsSync(join(snap, "evidence/stale.txt")));
  assert.equal(store.list().length, 1);
}

test("a person's tick is kept in the snapshot's page state, never as evidence", () => {
  const store = new LocalHistoryStore(tmp());
  const run = makeRun([item("one"), item("two")]);
  store.save(runFolder(run, { two: { done: true } }));
  const saved = store.read(runFolderName("f", C1))!;
  assert.deepEqual(saved.state, { two: { done: true } });
  assert.deepEqual(saved.run, run);
  assert.deepEqual(validateRun(saved.run, { dir: saved.dir }), []);
});

test("person evidence in a snapshot saved by an older version is dropped on read", () => {
  const store = new LocalHistoryStore(tmp());
  const agent = { kind: "log", origin: "verifier", summary: "log", text: "200", commit: C1 };
  const tick = { kind: "person", origin: "person", summary: "Ticked done by a person", commit: C1 };
  const run = makeRun([item("a", { status: "pass", evidence: [agent, tick] as RunItem["evidence"] })]);
  store.save(runFolder(run));
  assert.deepEqual(store.read(runFolderName("f", C1))!.run.sections[0].items[0].evidence, [agent]);
});

test("saving prunes older evidence of the same branch for checks that now pass", () => {
  const store = new LocalHistoryStore(tmp());
  const s1 = runWithGif({ commit: C1, created_at: "2026-12-20T00:00:00Z" });
  const other = runWithGif({ branch: "g", commit: C1, created_at: "2026-12-19T00:00:00Z" });
  store.save(s1);
  store.save(other);
  const s1Dir = join(store["dir"], "runs", runFolderName("f", C1));
  const otherDir = join(store["dir"], "runs", runFolderName("g", C1));
  store.save(runWithGif({ commit: C2, created_at: "2026-12-21T00:00:00Z" }));
  assert.ok(!existsSync(join(s1Dir, "evidence/a.gif")));
  assert.ok(existsSync(join(s1Dir, "run.json")));
  assert.ok(existsSync(join(otherDir, "evidence/a.gif")));
  assert.ok(existsSync(join(store["dir"], "runs", runFolderName("f", C2), "evidence/a.gif")));
});

test("a newer failure keeps older evidence", () => {
  const store = new LocalHistoryStore(tmp());
  store.save(runWithGif({ commit: C1, created_at: "2026-12-20T00:00:00Z" }));
  store.save(runWithGif({ commit: C2, created_at: "2026-12-21T00:00:00Z" }, "fail"));
  assert.ok(existsSync(join(store["dir"], "runs", runFolderName("f", C1), "evidence/a.gif")));
});

test("list marks release runs, orders oldest first; read of a missing run is undefined; starts round-trip", () => {
  const store = new LocalHistoryStore(tmp());
  store.save(runWithGif({ commit: C2, created_at: "2026-12-21T00:00:00Z", since: "v1" }));
  store.save(runWithGif({ branch: "g", commit: C1, created_at: "2026-12-19T00:00:00Z" }));
  const list = store.list();
  assert.deepEqual(list.map((r) => [r.branch, r.release]), [["g", false], ["f", true]]);
  assert.equal(store.read("missing"), undefined);
  assert.equal(store.read("../x"), undefined);
  assert.equal(store.readStart("nope"), undefined);
  const start = { since: "v1", head: C2, checks: [{ id: "a", source_run: "g-1111111", saved_id: "a", text: "t", carried: false }] };
  store.writeStart("f-2222222", start);
  assert.deepEqual(store.readStart("f-2222222"), start);
});

const cantBlockReads = process.platform === "win32" || process.getuid?.() === 0 ? "chmod can't block reads here (root or Windows)" : false;

test("a failed save leaves the old snapshot intact and no temp folder", { skip: cantBlockReads }, () => {
  const store = new LocalHistoryStore(tmp());
  const dir = runWithGif({});
  store.save(dir);
  const snap = join(store["dir"], "runs", runFolderName("f", C1));
  const before = readFileSync(join(snap, "run.json"), "utf8");
  mkdirSync(join(dir, "evidence/locked"));
  writeFileSync(join(dir, "evidence/locked/x"), "x");
  chmodSync(join(dir, "evidence/locked"), 0o000);
  writeFileSync(join(dir, "evidence/extra.txt"), "new");
  try {
    assert.throws(() => store.save(dir));
  } finally {
    chmodSync(join(dir, "evidence/locked"), 0o755);
  }
  assert.equal(readFileSync(join(snap, "run.json"), "utf8"), before);
  assert.ok(existsSync(join(snap, "evidence/a.gif")));
  assert.ok(!existsSync(join(snap, "evidence/extra.txt")));
  assert.deepEqual(readdirSync(join(store["dir"], "runs")), [runFolderName("f", C1)]);
  assert.equal(store.list().length, 1);
});

test("list ignores temp folders", () => {
  const store = new LocalHistoryStore(tmp());
  store.save(runWithGif({}));
  const runs = join(store["dir"], "runs");
  mkdirSync(join(runs, ".tmp-x-1"));
  writeFileSync(join(runs, ".tmp-x-1/run.json"), readFileSync(join(runs, runFolderName("f", C1), "run.json")));
  assert.equal(store.list().length, 1);
});

test("saving an older run after a newer one still prunes the older evidence", () => {
  const store = new LocalHistoryStore(tmp());
  store.save(runWithGif({ commit: C2, created_at: "2026-12-21T00:00:00Z" }));
  store.save(runWithGif({ commit: C1, created_at: "2026-12-20T00:00:00Z" }));
  assert.ok(!existsSync(join(store["dir"], "runs", runFolderName("f", C1), "evidence/a.gif")));
  assert.ok(existsSync(join(store["dir"], "runs", runFolderName("f", C2), "evidence/a.gif")));
});

test("history save migrates positional page state to item ids", () => {
  const store = new LocalHistoryStore(tmp());
  const dir = runFolder(makeRun([item("one"), item("two")]), { "0.1": { done: true } });
  store.save(dir);
  const saved = store.read(runFolderName("f", C1))!;
  assert.deepEqual(saved.state, { two: { done: true } });
});

test("list gives the commits a run was checked at, and survives a damaged saved run", () => {
  const root = tmp();
  const store = new LocalHistoryStore(root);
  const src = runWithGif({ commit: C1 });
  store.save(src);
  const damaged: unknown[] = [{}, null, { items: [null, { id: "x" }, { id: "y", evidence: [null, {}, { commit: 5 }, { commit: C2 }] }] }];
  mkdirSync(join(root, "runs", "damaged"), { recursive: true });
  writeFileSync(join(root, "runs", "damaged", "run.json"), JSON.stringify({ ...makeRun([]), created_at: "2027-01-01T00:00:00Z", sections: damaged }));
  assert.deepEqual(store.list().map((r) => r.checked_at), [[C1], [C2]]);
});

test("master start round-trips and is removable", () => {
  const store = new LocalHistoryStore(tmp());
  assert.equal(store.readMasterStart("f-1"), undefined);
  const s = { path: "/m.md", sha256: "ab", repo: "app", repos: { app: { commit: C1 } }, items: [{ id: "a", text: "t", steps: ["s"], repo: "app", uses: ["b"] }] };
  store.writeMasterStart("f-1", s);
  assert.deepEqual(store.readMasterStart("f-1"), s);
  assert.equal(store.readStart("f-1"), undefined);
  store.removeMasterStart("f-1");
  assert.equal(store.readMasterStart("f-1"), undefined);
  store.removeMasterStart("f-1");
});
