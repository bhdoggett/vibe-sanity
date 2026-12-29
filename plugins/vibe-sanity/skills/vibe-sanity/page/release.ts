/**
 * Release runs: find the PRs merged in `<ref>..HEAD` and their saved runs in
 * the history store, then build a release run from them, carrying a saved
 * result over only where the carry-over rule allows.
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { carryDecision, markedProblem, newestResult } from "./carry.ts";
import { branchTips, commitDate, commitExists, commitsInRange, isAncestor, mergeMessages, originUrl, pathsDirty, tipsWith, workIsIn } from "./git.ts";
import type { HistoryStore, ReleaseStart, SavedRunInfo, StartCheck } from "./history.ts";
import type { PageState } from "./checklist.ts";
import { detectHost, hostFor, matchPrs } from "./prhost.ts";
import { allRunItems, insideRun, sha256File } from "./run.ts";
import type { Retired, Run, RunItem } from "./run.ts";

export interface SourcePr {
  number?: number;
  title: string;
  branch: string;
  /** The commit in the range that brought it in. */
  sha: string;
}

export interface Sources {
  prs: SourcePr[];
  /** Saved runs per PR, oldest first within a PR. */
  runs: { pr: SourcePr; name: string; run: Run; state: PageState; dir: string }[];
  /** First-parent commits in the range no PR or saved run explains: "<short sha> <subject>". */
  unmatched: string[];
  hostNote: string;
}

const short = (sha: string) => sha.slice(0, 7);
const time = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -Infinity : t;
};

/** The PR or branch a merge commit's subject names, or undefined. */
export function parseMergeSubject(subject: string): { number?: number; branch: string } | undefined {
  let m = subject.match(/^Merge pull request #(\d+) from [^/\s]+\/(\S+)/);
  if (m) return { number: Number(m[1]), branch: m[2] };
  m = subject.match(/^Merged in (\S+) \(pull request #(\d+)\)/);
  if (m) return { number: Number(m[2]), branch: m[1] };
  m = subject.match(/^Merge branch '([^']+)'/);
  if (m) return { branch: m[1] };
  return undefined;
}

/** Asks the PR host; on no host or a failure, says why in a note with no credential in it. */
async function hostPrs(root: string, since: string, range: string[], env: NodeJS.ProcessEnv): Promise<{ prs: SourcePr[]; note: string }> {
  const fallback = (why: string) => ({ prs: [], note: `${why}; matched from git history` });
  const ref = detectHost(originUrl(root));
  if (!ref) return fallback("no PR host: not configured");
  const host = hostFor(ref, env, root);
  if ("unavailable" in host) return fallback(host.unavailable);
  let merged;
  try {
    merged = await host.mergedPrs(commitDate(root, since));
  } catch (e) {
    // The hosts reject with fixed, plain messages ("Bitbucket: 401"); keep only those.
    const msg = e instanceof Error ? e.message : "";
    return fallback(msg.startsWith(`${host.name}: `) ? msg : `${host.name}: the request failed`);
  }
  const { matched } = matchPrs(merged, range);
  return {
    prs: matched.map((p) => ({ number: p.number, title: p.title, branch: p.branch, sha: p.sha })),
    note: `${host.name}: ${matched.length} merged PR${matched.length === 1 ? "" : "s"} in the range`,
  };
}

/**
 * Whether the work a saved PR run checked is in the commit `sinceSha`:
 *
 * - "yes": all its commits are in that history.
 * - "copied": a squash, rebase or cherry-pick brought the changes in, and no
 *   branch that has the run's own commits holds more than that.
 * - "no": some of it is not there, or that can't be shown.
 * - "unknown": git no longer has all the commits, as happens some weeks after
 *   a branch is deleted, and the run began before `sinceSha`.
 *
 * Its date alone never makes it "yes": a PR verified before the since commit
 * may have been merged after it.
 */
export function hasShipped(root: string, info: SavedRunInfo, sinceSha: string): "yes" | "copied" | "no" | "unknown" {
  const commits = [...new Set([info.commit, ...info.checked_at])];
  const there = commits.filter((sha) => commitExists(root, sha));
  const open = there.filter((sha) => !isAncestor(root, sha, sinceSha));
  if (open.length > 0) {
    // Work often goes on after the run began, so a commit may have come in as part of a later one.
    const landed = [...new Set([...open, ...branchTips(root, info.branch)])].filter((sha) => workIsIn(root, sha, sinceSha));
    if (!open.every((sha) => landed.some((tip) => isAncestor(root, sha, tip)))) return "no";
    // Only a part was copied: the rest is still on a branch, or came in later.
    const tips = new Set(open.flatMap((sha) => tipsWith(root, sha)));
    if ([...tips].some((tip) => !landed.includes(tip) && !workIsIn(root, tip, sinceSha))) return "no";
  }
  if (there.length < commits.length) return time(info.created_at) >= time(commitDate(root, sinceSha)) ? "no" : "unknown";
  return open.length > 0 ? "copied" : "yes";
}

/** The PRs merged in `since..head`, and the saved runs for them. */
export async function findSources(
  root: string,
  sinceSha: string,
  head: string,
  store: HistoryStore,
  env: NodeJS.ProcessEnv,
): Promise<Sources> {
  const range = commitsInRange(root, sinceSha, head);
  const firstParent = mergeMessages(root, sinceSha, head).reverse(); // oldest first
  const { prs, note } = await hostPrs(root, sinceSha, range, env);
  const explained = new Set(prs.map((p) => p.sha));
  const known = (branch: string) => prs.some((p) => p.branch === branch);

  // Commits no PR covers: merge commit subjects.
  for (const c of firstParent) {
    if (explained.has(c.sha)) continue;
    const m = parseMergeSubject(c.subject);
    if (!m) continue;
    explained.add(c.sha);
    if (!known(m.branch)) prs.push({ ...(m.number !== undefined ? { number: m.number } : {}), title: m.branch, branch: m.branch, sha: c.sha });
  }

  // Not from before the since commit, so a reused branch name from before
  // doesn't come in. When that can't be told, only for a branch with no other
  // run: checks that may be too many are better than none.
  const all = store.list().filter((i) => !i.release).map((info) => ({ info, shipped: hasShipped(root, info, sinceSha) }));
  const sure = new Set(all.filter((r) => r.shipped === "no").map((r) => r.info.branch));
  const saved = all.filter((r) => r.shipped === "no" || (r.shipped !== "yes" && !sure.has(r.info.branch))).map((r) => r.info);

  // Saved runs whose commit landed in the range as it is (a fast-forward).
  const ancestors: string[] = [];
  for (const info of saved) {
    if (known(info.branch) || !isAncestor(root, info.commit, head) || isAncestor(root, info.commit, sinceSha)) continue;
    prs.push({ title: info.branch, branch: info.branch, sha: info.commit });
    ancestors.push(info.commit);
  }
  const unmatched = firstParent
    .filter((c) => !explained.has(c.sha) && !ancestors.includes(c.sha))
    .map((c) => `${short(c.sha)} ${c.subject}`);

  // Oldest in the range first.
  const order = new Map(firstParent.map((c, i) => [c.sha, i]));
  const pos = (p: SourcePr) => order.get(p.sha) ?? firstParent.findIndex((c) => isAncestor(root, p.sha, c.sha));
  prs.sort((a, b) => pos(a) - pos(b));

  // Each snapshot goes to exactly one PR (see ownerPr).
  const runs: Sources["runs"] = [];
  for (const pr of prs) {
    for (const info of saved) {
      if (info.branch !== pr.branch || ownerPr(root, info, prs) !== pr) continue;
      const got = store.read(info.name);
      if (got) runs.push({ pr, name: info.name, run: got.run, state: got.state, dir: got.dir });
    }
  }
  return { prs, runs, unmatched, hostNote: note };
}

/**
 * The PR a snapshot belongs to. A branch name merged as one PR owns all its
 * snapshots. Merged as several (a reused name), the snapshot goes to the
 * earliest of them (prs is in range order) whose merge commit has the
 * snapshot's commit in its history, else whose merge commit is no older than
 * the snapshot. A snapshot that fits none is dropped.
 */
function ownerPr(root: string, info: SavedRunInfo, prs: SourcePr[]): SourcePr | undefined {
  const mine = prs.filter((p) => p.branch === info.branch);
  if (mine.length <= 1) return mine[0];
  return (
    mine.find((p) => isAncestor(root, info.commit, p.sha)) ??
    mine.find((p) => time(commitDate(root, p.sha)) >= time(info.created_at))
  );
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "branch";
const label = (pr: SourcePr) => (pr.number !== undefined ? `PR #${pr.number}` : pr.branch);

/** Whether every evidence file the item names is in the snapshot, unchanged. */
function evidenceIntact(item: RunItem, snapDir: string): boolean {
  return item.evidence.every((e) => {
    if (!e.path) return true;
    const full = insideRun(snapDir, e.path);
    try {
      return full !== null && existsSync(full) && sha256File(full) === e.sha256;
    } catch {
      return false;
    }
  });
}

/** The commit of the item's newest evidence. */
function newestEvidenceCommit(item: RunItem, root: string): string {
  let best = item.evidence[0].commit;
  for (const e of item.evidence) if (time(commitDate(root, e.commit)) >= time(commitDate(root, best))) best = e.commit;
  return best;
}

/** A PR check that was merged into a master item, as an unrun item again. */
function unmerged(r: Retired): RunItem {
  return {
    id: r.id,
    text: r.text,
    ...(r.steps ? { steps: [...r.steps] } : {}),
    origin: "review",
    ...(r.surface ? { surface: r.surface } : {}),
    ...(r.risk ? { risk: r.risk } : {}),
    ...(r.paths ? { paths: [...r.paths] } : {}),
    evidence: [],
  };
}

/**
 * One PR's snapshots (oldest first) as release sources: no master items, and
 * each check merged into a master item put back, unrun. Older copies of such a
 * check are dropped, so no earlier result of it is carried.
 */
function prChecks(snaps: Sources["runs"]): Sources["runs"] {
  const gone = new Set<string>(); // merged into a master item by a newer snapshot
  return [...snaps]
    .reverse()
    .map((s) => {
      const all = allRunItems(s.run);
      // The master file's ids, and the run's own: an id collision renames a master item to "<id>-master".
      const masterIds = [...(s.run.master?.ids ?? []), ...all.filter((it) => it.origin === "master").map((it) => it.id)];
      const back = (s.run.retired ?? [])
        .filter((r) => r.merged_into !== undefined && masterIds.includes(r.merged_into))
        .filter((r) => !gone.has(r.id) && !all.some((it) => it.id === r.id))
        .map(unmerged);
      const items = [...all.filter((it) => it.origin !== "master" && !gone.has(it.id)), ...back];
      for (const it of back) gone.add(it.id);
      return { ...s, run: { ...s.run, sections: [{ heading: "Checks", items }] } };
    })
    .reverse();
}

/** Fills a release run from the sources, and the starting set to keep in the store. */
export function buildRelease(base: Run, runDir: string, since: string, sources: Sources, root: string): { run: Run; start: ReleaseStart } {
  const run: Run = { ...structuredClone(base), since, sections: [], not_covered: [] };
  const head = run.commit;
  const checks: StartCheck[] = [];
  const used = new Set<string>();

  for (const pr of sources.prs) {
    const snaps = prChecks(sources.runs.filter((r) => r.pr === pr));
    if (snaps.length === 0) continue;
    for (const s of snaps) {
      for (const line of s.run.not_covered ?? []) {
        const labelled = `${label(pr)}: ${line}`;
        if (!run.not_covered.includes(labelled)) run.not_covered.push(labelled);
      }
    }

    // Ids in the newest run's order, then any only older runs have.
    const ids: string[] = [];
    for (const s of [...snaps].reverse()) for (const it of allRunItems(s.run)) if (!ids.includes(it.id)) ids.push(it.id);

    const items: RunItem[] = [];
    for (const savedId of ids) {
      const found = newestResult(snaps, savedId) ?? (() => {
        const s = [...snaps].reverse().find((x) => allRunItems(x.run).some((it) => it.id === savedId))!;
        return { name: s.name, item: allRunItems(s.run).find((it) => it.id === savedId)! };
      })();
      const snap = snaps.find((s) => s.name === found.name)!;
      const saved = found.item;

      let id = savedId;
      if (used.has(id)) {
        const stem = `${savedId}-${pr.number !== undefined ? `pr${pr.number}` : slug(pr.branch)}`;
        id = stem;
        for (let n = 2; used.has(id); n++) id = `${stem}-${n}`;
      }
      used.add(id);

      // Not when a person marked it as a problem in that run or a later one: only a newer result settles that.
      const problem = snaps.slice(snaps.indexOf(snap)).some((s) => markedProblem(s.state, savedId));
      // Not with uncommitted changes under its paths: validate would refuse it.
      const carry =
        !problem && carryDecision(saved, root, head).carry && evidenceIntact(saved, snap.dir) && pathsDirty(root, saved.paths ?? []) === false;
      const item: RunItem = {
        id,
        text: saved.text,
        ...(saved.steps ? { steps: [...saved.steps] } : {}),
        origin: saved.origin,
        ...(saved.surface ? { surface: saved.surface } : {}),
        ...(saved.risk ? { risk: saved.risk } : {}),
        ...(saved.paths ? { paths: [...saved.paths] } : {}),
        evidence: [],
      };
      if (carry) {
        if (saved.status !== undefined) item.status = saved.status;
        if (saved.note !== undefined) item.note = saved.note;
        item.evidence = saved.evidence.map((e) => {
          if (!e.path) return { ...e };
          const rel = e.path.startsWith("evidence/") ? e.path.slice("evidence/".length) : e.path;
          const path = `evidence/carried/${snap.name}/${rel}`;
          mkdirSync(dirname(join(runDir, path)), { recursive: true });
          copyFileSync(join(snap.dir, e.path), join(runDir, path));
          return { ...e, path };
        });
        item.carried = {
          run: snap.name,
          branch: snap.run.branch,
          ...(pr.number !== undefined ? { pr: pr.number } : {}),
          commit: newestEvidenceCommit(saved, root),
        };
      }
      items.push(item);
      checks.push({
        id,
        source_run: snap.name,
        saved_id: savedId,
        text: saved.text,
        ...(saved.steps ? { steps: [...saved.steps] } : {}),
        ...(saved.paths ? { paths: [...saved.paths] } : {}),
        carried: carry,
      });
    }
    if (items.length === 0) continue; // nothing to collect from this PR: add no section for it
    run.sections.push({ heading: pr.number !== undefined ? `PR #${pr.number}: ${pr.title}` : pr.branch, items });
  }
  return { run, start: { since, head, checks } };
}
