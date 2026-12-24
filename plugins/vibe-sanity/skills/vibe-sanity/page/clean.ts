/**
 * `clean`: deletes old run folders in this worktree and old saved runs in the
 * history store. Nothing else ever deletes them, and recordings make them large.
 *
 * Every rule leans toward keeping: a saved run is what a release run carries
 * its checks from, so one that a release run uses, or that the next release
 * may need, stays.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type Args, beingServed, RUNS_DIR } from "./commands.ts";
import { branchTips, gitState, isAncestor, latestTagCommit, workIsIn, worktrees } from "./git.ts";
import { type HistoryStore, storeFor } from "./history.ts";
import { hasShipped } from "./release.ts";
import type { Run } from "./run.ts";

const DAY = 86_400_000;
const USAGE = "usage: cli.ts clean [--days <n>] [--keep <n>] [--gone] [--dry-run]";

interface Folder {
  name: string;
  dir: string;
  /** When it was last used, in ms. */
  used: number;
}

function sizeOf(dir: string): number {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) bytes += sizeOf(path);
    else if (entry.isFile()) bytes += statSync(path).size;
  }
  return bytes;
}

function sizeText(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(1)} kB`;
}

/** The newest of when the run began and when its results or ticks last changed. */
function lastUsed(dir: string, createdAt: string): number {
  const times = [Date.parse(createdAt)];
  for (const file of ["run.json", "page-state.json"]) {
    if (existsSync(join(dir, file))) times.push(statSync(join(dir, file)).mtimeMs);
  }
  return Math.max(...times.filter((t) => !Number.isNaN(t)));
}

function readRun(dir: string): Pick<Run, "branch" | "created_at"> | null {
  try {
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    return typeof run?.branch === "string" && typeof run.created_at === "string" && Array.isArray(run.sections) ? run : null;
  } catch {
    return null;
  }
}

/** Old run folders under `runsDir`, never a branch's newest or one being served; and the folders that are not runs. */
function oldRunFolders(runsDir: string, cutoff: number): { old: Folder[]; unreadable: string[] } {
  const found: (Folder & { branch: string; created: string })[] = [];
  const unreadable: string[] = [];
  const entries = existsSync(runsDir) ? readdirSync(runsDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(runsDir, entry.name);
    const run = readRun(dir);
    if (!run) unreadable.push(entry.name);
    else found.push({ name: entry.name, dir, branch: run.branch, created: run.created_at, used: lastUsed(dir, run.created_at) });
  }
  const newest = new Map<string, string>();
  for (const f of found.sort((a, b) => Date.parse(a.created) - Date.parse(b.created))) newest.set(f.branch, f.name);
  return { old: found.filter((f) => f.used < cutoff && newest.get(f.branch) !== f.name && !beingServed(f.dir)), unreadable };
}

/**
 * Old saved runs: not among the newest `keep`, not one with work that is not in
 * the last tag, and not the source of a release run that is recent or whose
 * folder still exists in a worktree. `unknown` holds those whose commits git
 * has dropped, so it can't say whether the work is in the tag.
 */
function oldSavedRuns(store: HistoryStore, root: string, keep: number, cutoff: number): { old: Folder[]; unknown: Folder[] } {
  const tag = latestTagCommit(root);
  const trees = worktrees(root);
  const needed = new Set<string>();
  for (const { name, start, written } of store.starts()) {
    const inUse = trees === null || trees.some((tree) => existsSync(join(tree, RUNS_DIR, name)));
    if (inUse || written >= cutoff) for (const check of start.checks) needed.add(check.source_run);
  }
  const old: Folder[] = [];
  const unknown: Folder[] = [];
  const all = store.list();
  for (const info of all.slice(0, Math.max(0, all.length - keep))) {
    if (needed.has(info.name)) continue;
    const dir = store.read(info.name)!.dir;
    const used = lastUsed(dir, info.created_at);
    if (used >= cutoff) continue;
    const shipped = tag && !info.release ? hasShipped(root, info, tag) : "yes";
    // A copy may be only part of a PR whose branch was rebased since: wait until the branch has shipped too.
    const more = tag && shipped === "copied" && branchTips(root, info.branch).some((tip) => !isAncestor(root, tip, tag) && !workIsIn(root, tip, tag));
    if (shipped !== "no" && !more) (shipped === "unknown" ? unknown : old).push({ name: info.name, dir, used });
  }
  return { old, unknown };
}

/** A whole number of 0 or more, or null: a slip must never read as 0 and delete everything. */
function count(args: Args, name: string, fallback: number): number | null {
  const v = args.flags[name];
  if (v === undefined) return fallback;
  return typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null;
}

export function cmdClean(args: Args): number {
  const days = count(args, "days", 30);
  const keep = count(args, "keep", 20);
  const unknown = Object.keys(args.flags).filter((f) => !["days", "keep", "gone", "dry-run"].includes(f));
  if (days === null || keep === null || unknown.length || args.positional.length || args.rest.length) {
    console.error(USAGE);
    return 2;
  }
  const dry = args.flags["dry-run"] === true;
  const { root } = gitState(process.cwd());
  const cutoff = Date.now() - days * DAY;
  const { old, unreadable } = oldRunFolders(join(root, RUNS_DIR), cutoff);
  const gone = args.flags.gone === true;
  const found = oldSavedRuns(storeFor(root), root, keep, cutoff);
  const saved = gone ? [...found.old, ...found.unknown] : found.old;

  let bytes = 0;
  const each = (heading: string, folders: Folder[]) => {
    if (folders.length) console.log(heading);
    for (const f of folders) {
      const size = sizeOf(f.dir);
      if (!dry) rmSync(f.dir, { recursive: true, force: true });
      bytes += size;
      console.log(`  ${basename(f.dir)}  ${sizeText(size)}  last used ${new Date(f.used).toISOString().slice(0, 10)}`);
    }
  };
  each("Run folders:", old);
  each("Saved runs:", saved);
  if (unreadable.length) console.log(`Left alone: ${unreadable.join(", ")} (no readable run.json)`);
  const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  if (!gone && found.unknown.length) {
    console.log(`Kept ${plural(found.unknown.length, "saved run")} whose commits git no longer has, so whether the work shipped is unknown. --gone takes these too.`);
  }
  console.log(`${dry ? "Would delete" : "Deleted"} ${plural(old.length, "run folder")} and ${plural(saved.length, "saved run")}, ${sizeText(bytes)}.`);
  return 0;
}
