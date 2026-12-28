/**
 * Joining a master checklist: the master items become sections of a run, and
 * the run records which commit of each repo they were run against.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type PageState, slugify } from "./checklist.ts";
import { dirtyBeside, gitState, gitStateOrNone, repoName } from "./git.ts";
import type { MasterStart } from "./history.ts";
import {
  type LinkFile,
  type MasterFile,
  type MasterItem,
  masterItems,
  normalizeRemote,
  readLinks,
  readMaster,
  repoNameFor,
  validateMaster,
  writeMaster,
} from "./master.ts";
import { allRunItems, type MasterRepoState, type Run, type RunItem, type RunSection, sha256File } from "./run.ts";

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

/** A checkout's state; the master file itself, uncommitted, doesn't make it dirty. */
function stateOf(dir: string, masterPath?: string): MasterRepoState {
  if (!existsSync(dir)) return {};
  try {
    const g = gitState(dir);
    return { dir: g.root, commit: g.commit, dirty: g.dirty && (masterPath === undefined || dirtyBeside(g.root, masterPath)) };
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
  masterPath?: string,
): Record<string, MasterRepoState> {
  const out: Record<string, MasterRepoState> = {};
  for (const r of m.repos) {
    if (r.name === ownName) out[r.name] = stateOf(ownRoot, masterPath);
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
  const repos = repoStates(m, root, own, given, readLinks(env), masterPath);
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

/**
 * Appends the run's ticked candidates to the master file, once each, and
 * records them in run.json's `promoted`. `root` is the run's repo. Never
 * creates the master file.
 */
export function promote(
  dir: string,
  run: Run,
  state: PageState,
  masterPath: string,
  root: string,
  pr?: number,
): { added: string[] } {
  // From disk: an earlier Done may have promoted since `run` was loaded.
  const file = join(dir, "run.json");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Run;
  const done = new Set(raw.promoted ?? []);
  const ticked = allRunItems(run).filter((i) => i.master_candidate && state[`promote:${i.id}`]?.done && !done.has(i.id));
  if (!ticked.length) return { added: [] };
  if (!existsSync(masterPath)) {
    console.error(`Nothing added: there is no master file at ${masterPath}. \`master init\` makes one.`);
    return { added: [] };
  }

  const m = readMaster(masterPath);
  const repo = run.master?.repo ?? repoNameFor(m, root);
  const taken = new Set(masterItems(m).map((x) => x.item.id));
  const added = { on: new Date().toISOString().slice(0, 10), from: basename(resolve(dir)), ...(pr ? { pr } : {}) };
  const ids = ticked.map((it) => {
    let id = it.id;
    if (taken.has(id)) {
      const suffixed = `${it.id}-${slugify(run.branch)}`;
      id = suffixed;
      for (let n = 2; taken.has(id); n++) id = `${suffixed}-${n}`;
    }
    taken.add(id);
    const why = it.master_candidate!.reason;
    const item: MasterItem = { id, text: it.text, added: why ? { ...added, why } : added };
    if (it.steps) item.steps = it.steps;
    if (it.surface) item.surface = it.surface;
    if (it.risk) item.risk = it.risk;
    if (repo) item.repo = repo;
    if (it.uses) item.uses = it.uses;
    if (it.paths) item.paths = it.paths;
    const heading = it.master_candidate!.area;
    const area = m.areas.find((a) => a.heading === heading);
    if (area) area.items.push(item);
    else m.areas.push({ heading, items: [item] });
    return id;
  });
  const problems = validateMaster(m);
  if (problems.length) throw new Error(`nothing added to ${masterPath}:\n- ${problems.join("\n- ")}`);
  writeMaster(masterPath, m);

  const promoted = [...done, ...ticked.map((i) => i.id)];
  writeFileSync(file, `${JSON.stringify({ ...raw, promoted }, null, 2)}\n`);
  run.promoted = promoted;

  const home = gitStateOrNone(dirname(masterPath)).root;
  console.log(
    `Added ${ids.length} check${ids.length === 1 ? "" : "s"} to ${masterPath}: ${ids.join(", ")}. ` +
      `The master checklist changed in ${repoName(home)}; commit it there.`,
  );
  return { added: ids };
}
