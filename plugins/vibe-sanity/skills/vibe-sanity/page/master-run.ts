/**
 * Joining a master checklist: the master items become sections of a run, and
 * the run records which commit of each repo they were run against.
 */
import { existsSync } from "node:fs";
import { gitState } from "./git.ts";
import type { MasterStart } from "./history.ts";
import { type LinkFile, type MasterFile, masterItems, normalizeRemote, readLinks, readMaster, repoNameFor } from "./master.ts";
import { type MasterRepoState, type Run, type RunItem, type RunSection, sha256File } from "./run.ts";

/** One section per master area, headed "Master: <area>"; every item has origin "master" and no status. */
export function masterSections(m: MasterFile): RunSection[] {
  return m.areas.map((a) => ({
    heading: `Master: ${a.heading}`,
    ...(a.note !== undefined ? { note: a.note } : {}),
    items: a.items.map((it) => {
      const item: RunItem = { id: it.id, text: it.text, origin: "master", evidence: [] };
      if (it.steps) item.steps = [...it.steps];
      if (it.surface) item.surface = it.surface;
      if (it.risk) item.risk = it.risk;
      if (it.repo) item.repo = it.repo;
      if (it.uses) item.uses = [...it.uses];
      if (it.paths) item.paths = [...it.paths];
      return item;
    }),
  }));
}

function stateOf(dir: string): MasterRepoState {
  if (!existsSync(dir)) return {};
  try {
    const g = gitState(dir);
    return { dir: g.root, commit: g.commit, dirty: g.dirty };
  } catch {
    return {};
  }
}

/** For each repo in the master file: this checkout, a `--repo name=dir` one, or the linked one; `{}` when unknown. */
export function repoStates(
  m: MasterFile,
  ownRoot: string,
  ownName: string,
  given: Record<string, string>,
  links: LinkFile,
): Record<string, MasterRepoState> {
  const out: Record<string, MasterRepoState> = {};
  for (const r of m.repos) {
    if (r.name === ownName) out[r.name] = stateOf(ownRoot);
    else if (given[r.name]) out[r.name] = stateOf(given[r.name]);
    else {
      const linked = r.remote ? links.checkouts[normalizeRemote(r.remote)] : undefined;
      out[r.name] = linked ? stateOf(linked) : {};
    }
  }
  return out;
}

/**
 * Reads the master file at `masterPath` and appends its items to `run`'s
 * sections. Throws when the file has problems or this repo is not in it.
 * `unknown` names the repos with no known checkout.
 */
export function addMaster(
  run: Run,
  masterPath: string,
  root: string,
  given: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): { run: Run; start: MasterStart; unknown: string[] } {
  const m = readMaster(masterPath);
  const own = repoNameFor(m, root);
  if (own === null) throw new Error(`this repo is not in ${masterPath}'s repos; add it`);
  const repos = repoStates(m, root, own, given, readLinks(env));
  const sha256 = sha256File(masterPath);

  const taken = new Set(run.sections.flatMap((s) => s.items.map((i) => i.id)));
  const sections = masterSections(m);
  const startItems: MasterStart["items"] = [];
  for (const it of sections.flatMap((s) => s.items)) {
    const original = it.id;
    let id = original;
    while (taken.has(id)) id = `${id}-master`;
    taken.add(id);
    it.id = id;
    const e: MasterStart["items"][number] = { id, text: it.text };
    if (id !== original) e.master_id = original;
    if (it.steps) e.steps = it.steps;
    if (it.surface) e.surface = it.surface;
    if (it.risk) e.risk = it.risk;
    if (it.repo) e.repo = it.repo;
    if (it.uses) e.uses = it.uses;
    startItems.push(e);
  }

  const next: Run = {
    ...run,
    sections: [...run.sections, ...sections],
    master: { path: masterPath, sha256, app: m.app, ids: masterItems(m).map((x) => x.item.id), repo: own, repos },
  };
  return {
    run: next,
    start: { path: masterPath, sha256, repo: own, repos, items: startItems },
    unknown: Object.keys(repos).filter((n) => repos[n].commit === undefined),
  };
}
