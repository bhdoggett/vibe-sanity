/**
 * The carry-over rule: when a saved check's result may come over into a
 * release run instead of being run again, and the check `validate` makes that
 * every carried item in a release run still meets it, against the store.
 *
 * Every rule leans toward running again: any doubt, missing data or git error
 * means the check is not carried.
 */
import type { PageState } from "./checklist.ts";
import { commitExists, pathsChanged, pathsMatchFiles, resolveRef } from "./git.ts";
import type { HistoryStore, ReleaseStart, StartCheck } from "./history.ts";
import { allRunItems } from "./run.ts";
import type { Evidence, Run, RunItem } from "./run.ts";

const short = (sha: string) => sha.slice(0, 7);

/** The newest result for a check across a branch's snapshots, oldest-first input. */
export function newestResult(snapshots: { name: string; run: Run }[], id: string): { name: string; item: RunItem } | undefined {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const item = allRunItems(snapshots[i].run).find((it) => it.id === id);
    if (item?.status !== undefined) return { name: snapshots[i].name, item };
  }
  return undefined;
}

/** Whether a person marked the check as a problem; a seeded mark is only the page's copy of the agent's result. */
export function markedProblem(state: PageState, id: string): boolean {
  return state[id]?.problem === true && state[id].seeded !== true;
}

export type CarryDecision = { carry: true } | { carry: false; reason: string };

const no = (reason: string): CarryDecision => ({ carry: false, reason });

/** Rules 1–5 of the spec for one saved item against the release HEAD. */
export function carryDecision(item: RunItem, root: string, head: string): CarryDecision {
  // 1. Passed or covered. A person's tick never carries: it comes from
  // page-state.json, which an agent can write, so the person ticks again.
  if (item.status !== "pass" && item.status !== "covered") {
    return no(`its saved result is ${item.status ?? "unset"}, not passed`);
  }
  if (item.evidence.length === 0) return no("it has no evidence to carry");
  // 2. No evidence taken with uncommitted changes.
  if (item.evidence.some((e) => e.dirty === true)) return no("some of its evidence was taken with uncommitted changes");
  // 3. It has paths.
  const paths = item.paths ?? [];
  if (paths.length === 0) return no("it has no paths");
  // 4 and 5, for every evidence commit.
  const commits = [...new Set(item.evidence.map((e) => e.commit))];
  for (const c of commits) {
    if (!c || !commitExists(root, c)) return no(`its evidence commit ${short(c ?? "")} is not in this repo`);
  }
  for (const c of commits) {
    const matches = pathsMatchFiles(root, c, paths);
    if (matches === null) return no(`could not read its paths at ${short(c)}`);
    if (!matches) return no(`its paths match no files at ${short(c)}`);
    const changed = pathsChanged(root, c, head, paths);
    if (changed === null) return no(`could not compare its paths from ${short(c)}`);
    if (changed.length > 0) return no(`its paths changed since ${short(c)}: changed: ${changed.join(", ")}`);
  }
  return { carry: true };
}

/** Evidence as a sorted multiset of (kind, origin, commit, sha256 or summary). */
function evidenceKey(evidence: Evidence[]): string {
  return JSON.stringify(evidence.map((e) => JSON.stringify([e.kind, e.origin, e.commit, e.sha256 ?? e.summary])).sort());
}

const sameList = (a: string[] | undefined, b: string[] | undefined) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/**
 * Every carried-item problem in a release run, checked against the store.
 * [] for a plain run: no `since`, nothing carried and no start in the store.
 */
export function checkCarried(run: Run, runName: string, root: string, store: HistoryStore): string[] {
  const items = allRunItems(run);
  const carried = items.filter((it) => it.carried !== undefined);
  const start = store.readStart(runName);
  if (run.since === undefined && carried.length === 0 && !start) return [];
  if (run.since === undefined) {
    // Removing `since` turns nothing off: nothing carries, and the starting set still holds.
    return [
      ...carried.map((it) => `item ${it.id}: carried, but this run has no since: only a release run can carry a check; run it again`),
      ...(start ? missingChecks(start, items, run) : []),
    ];
  }
  if (!start) {
    return carried.map((it) => `item ${it.id}: carried, but this release run's starting checks are not in the history store; run it again`);
  }

  const problems = missingChecks(start, items, run);

  // run.commit is editable; the start's head is not. Diffs run against it and,
  // when fix rounds moved on since init, against the repo's HEAD too.
  if (run.commit !== start.head) {
    for (const it of carried) {
      problems.push(`item ${it.id}: the run's commit differs from the one the release run started on; run it again`);
    }
    return problems;
  }
  const current = resolveRef(root, "HEAD");
  const heads = current === null || current === start.head ? [start.head] : [start.head, current];

  for (const it of carried) {
    const problem = current === null ? "this repo's HEAD could not be read" : carriedProblem(it, root, store, start, heads);
    if (problem) problems.push(`item ${it.id}: carried, but ${problem}; run it again`);
  }
  return problems;
}

/** Starting checks that are neither in the run nor retired. */
function missingChecks(start: ReleaseStart, items: RunItem[], run: Run): string[] {
  const present = new Set([...items.map((it) => it.id), ...(run.retired ?? []).map((r) => r.id)]);
  return start.checks
    .filter((c) => !present.has(c.id))
    .map((c) => `check ${c.id} from ${c.source_run} is missing: keep it or retire it with a reason`);
}

/** Why one carried item may not stay carried, or undefined when it may. */
function carriedProblem(
  it: RunItem,
  root: string,
  store: HistoryStore,
  start: ReleaseStart,
  heads: string[],
): string | undefined {
  const sc: StartCheck | undefined = start.checks.find((c) => c.id === it.id);
  if (!sc) return "it is not in this release run's starting checks";
  if (!sc.carried) return "it was not carried when this release run started";
  const source = store.read(sc.source_run);
  if (!source) return `its source run ${sc.source_run} is not in the history store`;
  const saved = allRunItems(source.run).find((s) => s.id === sc.saved_id);
  if (!saved) return `check ${sc.saved_id} is not in its source run ${sc.source_run}`;
  if (markedProblem(source.state, sc.saved_id)) return `a person marked it as a problem in ${sc.source_run}`;

  const c = it.carried!;
  if (c.run !== sc.source_run) return `its carried run ${c.run} is not its source run ${sc.source_run}`;
  if (c.branch !== source.run.branch) return `its carried branch ${c.branch} is not the source run's branch ${source.run.branch}`;
  if (!saved.evidence.some((e) => e.commit === c.commit)) return `its carried commit ${short(c.commit)} is not one of the saved evidence commits`;

  if (it.status !== undefined && it.status !== saved.status) {
    return `its status ${it.status} is not the saved result (${saved.status ?? "unset"})`;
  }
  if (evidenceKey(it.evidence) !== evidenceKey(saved.evidence)) return `its evidence is not the saved evidence from ${sc.source_run}`;
  if (it.text !== sc.text) return "its text changed since the saved run";
  if (!sameList(it.steps, sc.steps)) return "its steps changed since the saved run";
  const paths = it.paths ?? [];
  const dropped = (sc.paths ?? []).filter((p) => !paths.includes(p));
  if (dropped.length > 0) return `its paths dropped saved paths: ${dropped.join(", ")}`;

  // Rules 1-5 on the saved result and evidence (dirty flags included). Both the
  // saved paths and the run's paths must be clean: an exclude pathspec could
  // otherwise narrow the run's paths while keeping every saved string.
  const pathSets = sameList(sc.paths, paths) ? [paths] : [sc.paths ?? [], paths];
  for (const head of heads) {
    for (const ps of pathSets) {
      const d = carryDecision({ ...saved, paths: ps }, root, head);
      if (!d.carry) return d.reason;
    }
  }
  return undefined;
}
