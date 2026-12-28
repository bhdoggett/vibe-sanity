/**
 * The rules for a run that joined a master checklist: every master item is
 * there, fresh, worded as at the start, and passes only against known, clean,
 * unchanged commits. The start in the history store is trusted over run.json.
 */
import { basename } from "node:path";
import { dirtyBeside, gitState, type GitState, gitStateOrNone, isAncestor, sameBeside } from "./git.ts";
import type { PageState } from "./checklist.ts";
import { type HistoryStore, type MasterStart, storeFor } from "./history.ts";
import { allRunItems, type MasterRepoState, type Run, type RunItem } from "./run.ts";

const short = (sha: string) => sha.slice(0, 7);

/** A person's tick on a master item: the commit it was made on, when known. */
export interface Tick {
  commit?: string;
}

/**
 * The page state to save: each master item's tick carries the commit it was
 * made on. A tick that was already saved keeps its commit; a new one gets
 * `head`. Whatever commit the page sent is ignored.
 */
export function stampTicks(run: Run, next: PageState, prior: PageState, head: string): PageState {
  const master = new Set(allRunItems(run).filter((i) => i.origin === "master").map((i) => i.id));
  const out: PageState = {};
  for (const [id, entry] of Object.entries(next)) {
    const { commit: _sent, ...rest } = entry;
    if (master.has(id) && rest.done === true) {
      const before = prior[id];
      out[id] = { ...rest, commit: before?.done === true && before.commit ? before.commit : head };
    } else out[id] = rest;
  }
  return out;
}

/** The master repos an item runs against: its `repo` (the run's own when unset) and its `uses`. */
export function itemRepos(run: Run, item: RunItem): string[] {
  return [...new Set([item.repo ?? run.master!.repo, ...(item.uses ?? [])])];
}

function head(dir: string): GitState | undefined {
  try {
    return gitState(dir);
  } catch {
    return undefined;
  }
}

/**
 * Why one repo holds an item back, or null. The run's own repo moves in fix
 * rounds, so there the item's newest evidence must be clean and on HEAD, and
 * the tree clean now. The master file is the one exception: promotion rewrites
 * it, so its uncommitted changes, and a commit changing only it, don't count.
 * Any other repo must be as recorded: known, clean, and still on that commit,
 * with no uncommitted changes since.
 */
function blockReason(run: Run, item: RunItem, name: string, root: string, tick?: Tick): { why: string; fix: string } | null {
  const refresh = "`master refresh <run>`";
  const unknown = {
    why: "unknown",
    fix: `run \`master link --checkout\` in that repo (or pass --repo ${name}=<dir>), then ${refresh}`,
  };
  const dirtyFix = "commit or stash its changes, then";
  if (name === run.master!.repo) {
    const g = head(root);
    if (!g) return unknown;
    const file = run.master!.path;
    // A person's tick stands in for the evidence: it holds on the commit it was made on.
    const newest = tick ? undefined : item.evidence.at(-1);
    if (newest?.dirty || (g.dirty && dirtyBeside(g.root, file))) {
      return { why: "had uncommitted changes", fix: `${dirtyFix} run the item again` };
    }
    if (tick && !tick.commit) return { why: "ticked with no commit recorded", fix: "tick it again on the page" };
    const at = tick?.commit ?? newest?.commit;
    if (at && !sameBeside(g.root, at, g.commit, file)) {
      return { why: `moved from ${short(at)} to ${short(g.commit)}`, fix: tick ? "check it again and tick it again" : "run the item again" };
    }
    return null;
  }
  const state: MasterRepoState = run.master!.repos[name] ?? {};
  if (!state.dir || !state.commit) return unknown;
  if (state.dirty !== false) return { why: "had uncommitted changes", fix: `${dirtyFix} ${refresh} and run the item again` };
  const now = head(state.dir);
  if (!now) return unknown;
  if (now.commit !== state.commit) {
    return { why: `moved from ${short(state.commit)} to ${short(now.commit)}`, fix: `${refresh}, then run the item again` };
  }
  if (now.dirty) return { why: "has uncommitted changes", fix: `${dirtyFix} ${refresh} and run the item again` };
  return null;
}

/**
 * Whether a master item's newest evidence is from a commit of the run's own
 * repo that HEAD has moved on from (beyond the master file alone).
 */
export function ownEvidenceMoved(run: Run, item: RunItem, root: string): boolean {
  if (!run.master || item.origin !== "master") return false;
  const newest = item.evidence.at(-1);
  if (!newest || !itemRepos(run, item).includes(run.master.repo)) return false;
  const g = head(root);
  return !!g && !sameBeside(g.root, newest.commit, g.commit, run.master.path);
}

/** The names of the item's repos that keep it from passing; [] when it may pass, or is no master item. */
export function blockedRepos(run: Run, item: RunItem, root: string): string[] {
  if (!run.master || item.origin !== "master") return [];
  return itemRepos(run, item).filter((name) => blockReason(run, item, name, root) !== null);
}

/**
 * As `blockedRepos`, with why, as the report words it: "api unknown". With
 * `tick`, the person ticked it: the tick's commit is checked, not the evidence.
 */
export function blockedReasons(run: Run, item: RunItem, root: string, tick?: Tick): string[] {
  if (!run.master || item.origin !== "master") return [];
  return itemRepos(run, item).flatMap((name) => {
    const block = blockReason(run, item, name, root, tick);
    return block ? [`${name} ${block.why}`] : [];
  });
}

/** A master run whose start is not in the store, so its wording can't be checked. */
export function masterStartMissing(dir: string, run: Run): boolean {
  if (!run.master) return false;
  try {
    return storeFor(gitStateOrNone(dir).root).readMasterStart(basename(dir)) === undefined;
  } catch {
    return true;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const stateKey = (repos: Record<string, MasterRepoState>) =>
  Object.keys(repos).sort().map((n) => [n, repos[n].dir ?? null, repos[n].commit ?? null, repos[n].dirty ?? null]);

/** The master items the run must hold, and those missing. Without a start, run.json's own file ids. */
function missingIds(run: Run, start: MasterStart | undefined): string[] {
  const present = allRunItems(run).filter((i) => i.origin === "master").map((i) => i.id);
  if (start) return start.items.map((i) => i.id).filter((id) => !present.includes(id));
  // An id that collided at init got "-master" appended.
  return run.master!.ids.filter((id) => !present.some((p) => p === id || p.replace(/(-master)+$/, "") === id));
}

/** Every master problem with a run; [] for a run that never joined a master checklist. */
export function masterProblems(dir: string, run: Run, store: HistoryStore, root: string): string[] {
  const start = store.readMasterStart(basename(dir));
  if (!run.master) {
    return start ? ["run: this run was started with a master checklist, but `master` is gone from run.json; put it back"] : [];
  }
  const out = missingIds(run, start).map(
    (id) => `master item ${id} is missing from the run; master items can't be removed or merged away; to drop one, use \`master remove\` on the master file`,
  );
  if (start && (run.master.repo !== start.repo || !same(stateKey(run.master.repos), stateKey(start.repos)))) {
    out.push("run: the repos recorded in run.json differ from the run's start; `master refresh <run>` records them again");
  }
  const base = start?.repos[start.repo]?.commit ?? run.commit;
  for (const item of allRunItems(run).filter((i) => i.origin === "master")) {
    const p = (what: string) => out.push(`master item ${item.id}: ${what}`);
    if (item.carried) p("a master item is never carried; it always runs fresh in this run");
    for (const commit of new Set(item.evidence.map((e) => e.commit))) {
      if (!isAncestor(root, base, commit)) p(`evidence from commit ${short(commit)}, which is not from this run; run the item again`);
    }
    const began = start?.items.find((i) => i.id === item.id);
    if (start && !began) p("not in the master checklist's start; add it to the master file, not the run");
    if (began) {
      if (item.text !== began.text || !same(item.steps, began.steps)) {
        p("wording differs from the master checklist; edit the master file, not the run");
      }
      if (item.surface !== began.surface || item.risk !== began.risk) {
        p("surface or risk differ from the master checklist; edit the master file, not the run");
      }
      if (item.repo !== began.repo || !same(item.uses, began.uses)) {
        p("repo or uses differ from the master checklist; edit the master file, not the run");
      }
    }
    if (item.status === "pass" || item.status === "covered") {
      for (const name of itemRepos(run, item)) {
        const block = blockReason(run, item, name, root);
        if (block) p(`can't pass: repo ${name} ${block.why}; ${block.fix}`);
      }
    }
  }
  return out;
}
