/** `cli.ts master ...`: the commands that read and change the master checklist file. */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { type Args, readRaw, repoFlags, runDir, writeRaw } from "./commands.ts";
import { type Checklist, type PageState, parsePageState, renderHtml } from "./checklist.ts";
import { openInBrowser } from "./server.ts";
import { fileUpdated, gitStateOrNone, originUrl, repoName } from "./git.ts";
import {
  findMaster,
  MASTER_FILE,
  masterItems,
  normalizeRemote,
  readLinks,
  readMaster,
  validateMaster,
  writeLinks,
  writeMaster,
} from "./master.ts";
import type { MasterFile, MasterItem, MasterRepo } from "./master.ts";
import { itemRepos, ownEvidenceMoved } from "./master-check.ts";
import { promote, repoStates } from "./master-run.ts";
import { storeFor } from "./history.ts";
import { servePage, shellWord } from "./server.ts";
import { allRunItems, type MasterRepoState, pageStateForRun, type Run, validateRun } from "./run.ts";

const str = (args: Args, name: string): string | undefined => {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
};
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter((x) => x.length > 0);

/** The master file as markdown: areas as headings, items as bullets, steps numbered under them. */
export function masterMarkdown(m: MasterFile): string {
  const out: string[] = [`# ${m.app}`, ""];
  for (const p of m.intro ?? []) out.push(p, "");
  for (const a of m.areas) {
    out.push(`## ${a.heading}`, "");
    if (a.note) out.push(a.note, "");
    for (const it of a.items) {
      out.push(`- ${it.text}`);
      (it.steps ?? []).forEach((s, i) => out.push(`  ${i + 1}. ${s}`));
    }
    out.push("");
  }
  if (m.not_covered?.length) out.push("## Not covered", "", ...m.not_covered.map((n) => `- ${n}`), "");
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

const today = () => new Date().toISOString().slice(0, 10);
const NO_MASTER = "No master checklist found; run master init or pass --master <path>";

function cmdFind(root: string, args: Args): number {
  const path = findMaster(root, { flag: str(args, "master") });
  if (!path) return 0;
  console.log(path);
  let n = "?";
  try {
    n = String(masterItems(readMaster(path)).length);
  } catch {
    /* an unreadable file: `validate` says why */
  }
  console.error(`(${n} items)`);
  return 0;
}

function cmdLink(root: string, args: Args): number {
  const url = originUrl(root);
  if (!url) {
    console.error("This repo has no origin remote to link by; add one with `git remote add origin <url>`");
    return 1;
  }
  const target = args.positional[1];
  if (!target && !args.flags.checkout) {
    console.error("master link needs <path> or --checkout");
    return 2;
  }
  const key = normalizeRemote(url);
  const links = readLinks();
  if (target) links.masters[key] = resolve(target);
  if (args.flags.checkout) links.checkouts[key] = root;
  writeLinks(links);
  return 0;
}

function cmdAddItem(m: MasterFile, args: Args): MasterFile {
  const area = str(args, "area");
  const id = str(args, "id");
  const text = str(args, "text");
  if (!area || !id || !text) throw new Error("master add needs --area, --id and --text");
  if (masterItems(m).some((x) => x.item.id === id)) throw new Error(`the id "${id}" is already used`);
  const why = str(args, "why");
  const item: MasterItem = { id, text, added: { on: today(), from: "manual", ...(why ? { why } : {}) } };
  const steps = args.all.steps;
  if (steps?.length) item.steps = steps;
  const surface = str(args, "surface");
  if (surface) item.surface = surface as MasterItem["surface"];
  const risk = str(args, "risk");
  if (risk) item.risk = risk as MasterItem["risk"];
  const repo = str(args, "repo");
  if (repo) item.repo = repo;
  const uses = str(args, "uses");
  if (uses) item.uses = list(uses);
  const paths = str(args, "paths");
  if (paths) item.paths = list(paths);
  const hit = m.areas.find((a) => a.heading === area);
  if (hit) hit.items.push(item);
  else m.areas.push({ heading: area, items: [item] });
  return m;
}

/** Drops the person's "done" ticks for these items: they were made against other code. */
function untick(dir: string, run: Run, ids: string[]): void {
  const file = join(dir, "page-state.json");
  let state;
  try {
    state = parsePageState(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return;
  }
  if (!state) return;
  state = pageStateForRun(run, state);
  for (const id of ids) if (state[id]?.done) state[id].done = false;
  writeFileSync(file, JSON.stringify(state, null, 2));
}

/**
 * Records the other repos' commits again, and clears the result of every
 * master item using a repo that changed, or whose evidence this repo's HEAD
 * has moved past (beyond the master file alone), so it is run again.
 */
function cmdRefresh(args: Args): number {
  const target = args.positional[1];
  if (!target) {
    console.error("master refresh needs <run>");
    return 2;
  }
  const dir = runDir(target);
  const run = readRaw(dir);
  if (!run.master) {
    console.error("this run has no master checklist; start one with `init --master`");
    return 1;
  }
  const problems = validateRun(run, { dir });
  if (problems.length) throw new Error(`run.json is not valid:\n- ${problems.join("\n- ")}`);
  const { root } = gitStateOrNone(dir);
  const store = storeFor(root);
  const start = store.readMasterStart(basename(dir));
  const own = start?.repo ?? run.master.repo;
  const old = start?.repos ?? run.master.repos;

  let listed: MasterRepo[] = [];
  try {
    listed = readMaster(run.master.path).repos;
  } catch {
    // Gone or broken mid-run: the recorded checkouts still work.
  }
  const names = Object.keys(old).filter((n) => n !== own);
  const file: MasterFile = {
    schema_version: 1,
    app: run.master.app,
    repos: names.map((name) => ({ name, remote: listed.find((r) => r.name === name)?.remote })),
    areas: [],
  };
  const { given } = repoFlags(args);
  const links = readLinks();
  const found = repoStates(file, root, own, given, links);
  // With no --repo and no link, look where it was last time.
  const last: Record<string, string> = {};
  for (const n of names) if (!found[n]?.commit && !given[n] && old[n].dir) last[n] = old[n].dir;
  const repos: Record<string, MasterRepoState> = { ...old, ...repoStates(file, root, own, { ...given, ...last }, links) };

  const changed = names.filter((n) => old[n].commit !== repos[n].commit || (old[n].dirty === true && !repos[n].dirty));
  const cleared: string[] = [];
  for (const item of allRunItems(run).filter((i) => i.origin === "master")) {
    const began = start?.items.find((i) => i.id === item.id);
    const recorded = { ...item, ...(began ? { repo: began.repo, uses: began.uses } : {}) };
    const moved = itemRepos(run, recorded).some((n) => changed.includes(n)) || ownEvidenceMoved({ ...run, master: { ...run.master!, repo: own } }, recorded, root);
    if (!moved) continue;
    delete item.status;
    delete item.note;
    item.evidence = [];
    cleared.push(item.id);
  }
  run.master.repo = own;
  run.master.repos = repos;
  writeRaw(dir, run);
  if (start) store.writeMasterStart(basename(dir), { ...start, repos });
  untick(dir, run, cleared);

  for (const n of names) {
    if (!repos[n].commit) console.error(`${n}: no known checkout; pass --repo ${n}=<dir>`);
    else if (repos[n].dirty) console.error(`${n}: has uncommitted changes; commit them, then refresh again`);
  }
  console.log(cleared.length ? `Cleared, run again: ${cleared.join(", ")}` : "Nothing to clear: no repo changed.");
  return 0;
}

/** Writes the run's ticked candidates to the master file, as Done on the page does. */
function cmdPromote(args: Args): number {
  const target = args.positional[1];
  if (!target) {
    console.error("master promote needs <run>");
    return 2;
  }
  const dir = runDir(target);
  const run = readRaw(dir);
  const problems = validateRun(run, { dir });
  if (problems.length) throw new Error(`run.json is not valid:\n- ${problems.join("\n- ")}`);
  const flag = str(args, "master");
  const path = flag ? resolve(flag) : run.master?.path ?? run.master_ref?.path;
  if (!path) {
    console.error("this run points at no master file; pass --master <path>");
    return 1;
  }
  let state: PageState = {};
  try {
    state = parsePageState(JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8"))) ?? {};
  } catch {
    // Never opened: nothing is ticked.
  }
  if (!existsSync(path)) {
    console.error(`Nothing added: there is no master file at ${path}. \`master init\` makes one.`);
    return 1;
  }
  const { added } = promote(dir, run, state, path, gitStateOrNone(dir).root);
  if (!added.length) console.log("Nothing to promote: no candidate is ticked that is not already added.");
  return 0;
}

/** The draft that `init` writes beside the master file, and `review` reads. */
const DRAFT_END = ".draft.json";
/** The person's ticks on a draft, kept beside it until the master file is written. */
const ticksFile = (draft: string) => `${draft}.state.json`;

function readTicks(draft: string): PageState {
  const file = ticksFile(draft);
  if (!existsSync(file)) return {};
  let state: PageState | null = null;
  try {
    state = parsePageState(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    // Said below.
  }
  // Never start again all ticked: that would bring back checks the person dropped.
  if (!state) throw new Error(`cannot read the saved ticks in ${file}; fix it, or delete it to start all ticked`);
  return state;
}

/** A remote safe to commit: an http password or token in it is dropped. */
function publicRemote(url: string): string {
  return url.replace(/^(https?:\/\/)[^/]*@/i, "$1").replace(/^([a-z][a-z0-9+.-]*:\/\/[^/:@]+):[^/]*@/i, "$1@");
}

/** Starts the first master list: an empty draft for the cartographer to fill. */
function cmdMasterInit(root: string, args: Args): number {
  const app = str(args, "app");
  const flags = args.all.repo ?? [];
  if (!app || flags.some((v) => v.indexOf("=") < 1)) {
    console.error("master init needs --app <name>, and each --repo as <name>=<dir>");
    return 2;
  }
  const names = flags.map((v) => v.slice(0, v.indexOf("=")));
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) {
    console.error(`--repo ${twice} is given twice`);
    return 2;
  }
  const output = resolve(str(args, "output") ?? join(root, MASTER_FILE));
  if (!output.endsWith(".json")) {
    console.error("--output must end in .json");
    return 2;
  }
  const draft = `${output.slice(0, -".json".length)}${DRAFT_END}`;
  if (existsSync(output)) throw new Error(`the master file ${output} already exists; change it with master add and master remove`);
  if (existsSync(draft)) throw new Error(`the draft ${draft} already exists; run master review on it, or delete it to start again`);

  const dirs: [string, string][] = [[repoName(root), root], ...Object.entries(repoFlags(args).given)];
  const repos = dirs.map(([name, dir], i): MasterRepo => {
    if (i > 0 && !existsSync(join(dir, ".git"))) throw new Error(`--repo ${name}: ${dir} is not the root of a git checkout`);
    const url = originUrl(dir);
    if (!url) console.error(`Note: ${name} has no origin remote, so it can't be told apart from other checkouts`);
    return url ? { name, remote: publicRemote(url) } : { name };
  });
  const m: MasterFile = { schema_version: 1, app, repos, areas: [], not_covered: [] };
  const problems = validateMaster(m);
  if (problems.length) throw new Error(`cannot start the draft:\n- ${problems.join("\n- ")}`);
  // Ticks left from an earlier draft of the same name don't apply to this one.
  rmSync(ticksFile(draft), { force: true });
  writeMaster(draft, m);
  console.log(draft);
  for (const [name, dir] of dirs) console.log(`${name}: ${dir}`);
  return 0;
}

/** One line on when an item joined the list, from where, and why. */
export function provenance(added: MasterItem["added"]): string {
  const where =
    added.from === "bootstrap"
      ? `In the first list, ${added.on}`
      : added.from === "manual"
      ? `Added by hand, ${added.on}`
      : `Added ${added.on} from ${added.pr ? `PR #${added.pr}` : `the run ${added.from}`}`;
  return added.why ? `${where}. Why: ${added.why}` : where;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The master checklist as a page of its own: badged as the master list, with
 * where it lives, when it last changed, and each item's history.
 */
export function masterChecklist(m: MasterFile, where: { file: string; repo?: string; updated?: string }): Checklist {
  // Ticks are kept in the browser under this key: one per master file, never shared with another page of the same title.
  const key = `master:${where.repo ? `${where.repo}/` : ""}${where.file}`;
  const count = masterItems(m).length;
  return {
    title: m.app,
    badge: "Master sanity checklist",
    meta: [
      ...(where.repo ? [where.repo] : []),
      where.file,
      ...(where.updated ? [where.updated] : []),
      `${plural(count, "check")} in ${plural(m.areas.length, "area")}`,
    ],
    // The team's own words when the file has them; otherwise what the list is for.
    intro: m.intro?.length
      ? m.intro
      : [
        "The app's standing list: what must always work before a production deploy. It is not tied to one PR.",
        "To check it for real, start a run with `init --master`: these items join that run and each needs fresh proof.",
        "Write your own text here with an `intro` list in the master file.",
      ],
    sections: m.areas.map((a) => ({
      heading: a.heading,
      notes: a.note ? [a.note] : [],
      items: a.items.map((it) => ({ id: it.id, text: it.text, steps: it.steps, children: [], provenance: provenance(it.added) })),
    })),
    notCovered: m.not_covered?.length ? m.not_covered : undefined,
    notCoveredLabel: "Not covered (left out on purpose)",
    repo: where.repo,
    key,
  };
}

/** "Last updated <date>", from git when the file is committed, else from its newest item. */
function lastUpdated(path: string, m: MasterFile): string {
  const root = gitStateOrNone(dirname(path)).root;
  const git = root ? fileUpdated(root, path) : { date: null, edited: true };
  const newest = masterItems(m).map((x) => x.item.added.on).sort().at(-1);
  const date = git.date ?? newest;
  if (!date) return git.edited ? "Not committed yet" : "";
  return `Last updated ${date}${git.edited ? ", with edits not committed" : ""}`;
}

/** The draft as a page: one section per area. */
export function draftChecklist(m: MasterFile, draft: string): Checklist {
  return {
    title: `Master checklist draft: ${m.app}`,
    badge: "Master checklist draft",
    intro: [
      "Every check starts ticked. Untick the ones to drop, then press the Send button: the ticked checks are saved as the master checklist.",
      "Problem and Skip also untick a check, so it is dropped. Use Note to say what to reword and leave it ticked.",
      ],
    sections: m.areas.map((a) => ({
      heading: a.heading,
      notes: a.note ? [a.note] : [],
      items: a.items.map((it) => ({ id: it.id, text: it.text, steps: it.steps, children: [] })),
    })),
    notCovered: m.not_covered?.length ? m.not_covered : undefined,
    notCoveredLabel: "Not covered (no check yet)",
    plainSteps: true,
    key: draft,
    home: draft,
  };
}

/** The person prunes a draft on the page; only Done writes the master file. */
async function cmdMasterReview(args: Args, agent: string): Promise<number> {
  const target = args.positional[1];
  if (!target || !target.endsWith(DRAFT_END)) {
    console.error(`master review needs <draft>, the ${DRAFT_END} file that master init printed`);
    return 2;
  }
  const draft = resolve(target);
  const path = `${draft.slice(0, -DRAFT_END.length)}.json`;
  const taken = () => new Error(`the master file ${path} already exists; a draft never replaces it`);
  if (existsSync(path)) throw taken();
  const m = readMaster(draft);
  const all = masterItems(m);
  if (!all.length) throw new Error(`the draft ${draft} has no checks yet; fill it first (roles/cartographer.md)`);
  const other = all.filter(({ item }) => item.added.from !== "bootstrap").map(({ item }) => item.id);
  if (other.length) throw new Error(`in a draft, added.from must be "bootstrap"; fix: ${other.join(", ")}`);

  const earlier = readTicks(draft);
  // Ticked as the person's own choice, so what they leave ticked is what they kept.
  const initial: PageState = Object.fromEntries(all.map(({ item }) => [item.id, earlier[item.id] ?? { done: true, seeded: false }]));
  const { how, state } = await servePage({
    list: draftChecklist(m, draft),
    agent,
    initial,
    port: str(args, "port") !== undefined ? Number(str(args, "port")) : undefined,
    open: !args.flags["no-open"],
    timeoutHours: Number(str(args, "timeout-hours") ?? 12),
    restart: ["node", process.argv[1] ?? "cli.ts", "master", "review", draft].map(shellWord).join(" "),
    // Every id written, so a check with no entry is not ticked again next time.
    save: async (next) => {
      const file = ticksFile(draft);
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(all.map(({ item }) => [item.id, next[item.id] ?? { done: false }])), null, 2));
      renameSync(`${file}.tmp`, file);
    },
  });
  if (how !== "done") {
    console.log(`Timed out: nothing was written. The draft is kept: ${draft}`);
    return 0;
  }

  const kept = new Set(all.filter(({ item }) => state[item.id]?.done).map(({ item }) => item.id));
  const notes = all.filter(({ item }) => state[item.id]?.note?.trim());
  if (notes.length) {
    console.log("Notes left on the page:");
    for (const { item } of notes) console.log(`- ${item.id}${kept.has(item.id) ? "" : " (dropped)"}: ${state[item.id].note!.trim()}`);
  }
  if (!kept.size) {
    console.error(`Nothing is ticked, so nothing was written. The draft is kept: ${draft}`);
    return 1;
  }
  // The page can stay open for hours.
  if (existsSync(path)) throw taken();
  const areas = m.areas.map((a) => ({ ...a, items: a.items.filter((it) => kept.has(it.id)) })).filter((a) => a.items.length);
  writeMaster(path, { ...m, areas });
  rmSync(draft);
  rmSync(ticksFile(draft), { force: true });
  console.log(`Kept ${kept.size} ${kept.size === 1 ? "check" : "checks"}, dropped ${all.length - kept.size}. Wrote ${path} and deleted the draft.`);
  return 0;
}

const SUBCOMMANDS = ["init", "review", "find", "link", "add", "remove", "list", "render", "validate", "refresh", "promote"];

export async function cmdMaster(args: Args, agent: string): Promise<number> {
  const sub = args.positional[0];
  const root = gitStateOrNone(process.cwd()).root;
  switch (sub) {
    case "init": return cmdMasterInit(root, args);
    case "review": return cmdMasterReview(args, agent);
    case "find": return cmdFind(root, args);
    case "link": return cmdLink(root, args);
    case "refresh": return cmdRefresh(args);
    case "promote": return cmdPromote(args);
    case "add": case "remove": case "list": case "render": case "validate": {
      const path = findMaster(root, { flag: str(args, "master") });
      if (!path) {
        console.error(NO_MASTER);
        return 1;
      }
      switch (sub) {
        case "validate": {
          let raw: unknown;
          try {
            raw = JSON.parse(readFileSync(path, "utf8"));
          } catch (e) {
            console.error(`cannot read the master file ${path}: ${(e as Error).message}`);
            return 1;
          }
          const problems = validateMaster(raw);
          if (problems.length) {
            console.error(`the master file ${path} has problems:\n- ${problems.join("\n- ")}`);
            return 1;
          }
          console.log(`${path} is valid`);
          return 0;
        }
        case "list":
          for (const { area, item } of masterItems(readMaster(path))) console.log(`${area} · ${item.id} · ${item.text}`);
          return 0;
        case "render": {
          if (args.flags.html) {
            const m = readMaster(path);
            const home = gitStateOrNone(dirname(path)).root;
            // git gives the resolved root (macOS's /tmp is /private/tmp), so resolve the file too.
            const file = home ? relative(home, realpathSync(path)) : basename(path);
            const list = masterChecklist(m, { file, repo: home ? repoName(home) : undefined, updated: lastUpdated(path, m) });
            // By default into .vibe-sanity/, which ignores itself: a page beside the file would be uncommitted work.
            let out: string;
            const flag = str(args, "output");
            if (flag) {
              out = resolve(flag);
              mkdirSync(dirname(out), { recursive: true });
            }
            else if (home) {
              const folder = join(home, ".vibe-sanity");
              mkdirSync(folder, { recursive: true });
              if (!existsSync(join(folder, ".gitignore"))) writeFileSync(join(folder, ".gitignore"), "*\n");
              out = join(folder, "master.html");
            } else out = join(dirname(path), "vibe-sanity.master.html");
            writeFileSync(out, renderHtml(list, { agent }));
            console.log(`Wrote ${out}`);
            if (!args.flags["no-open"]) openInBrowser(out);
            return 0;
          }
          const md = masterMarkdown(readMaster(path));
          const output = str(args, "output");
          if (output) {
            writeFileSync(resolve(output), md);
            console.log(`Wrote ${resolve(output)}`);
          } else process.stdout.write(md);
          return 0;
        }
        case "remove": {
          const id = args.positional[1];
          if (!id) {
            console.error("master remove needs an item id");
            return 2;
          }
          const m = readMaster(path);
          if (!masterItems(m).some((x) => x.item.id === id)) throw new Error(`no item with the id "${id}"`);
          for (const a of m.areas) a.items = a.items.filter((it) => it.id !== id);
          writeMaster(path, m);
          return 0;
        }
        default: {
          const m = cmdAddItem(readMaster(path), args);
          const problems = validateMaster(m);
          if (problems.length) throw new Error(`the new item is not valid:\n- ${problems.join("\n- ")}`);
          writeMaster(path, m);
          return 0;
        }
      }
    }
    default:
      console.error(`master: unknown subcommand ${sub ?? "(none)"}; one of ${SUBCOMMANDS.join(", ")} (see \`cli.ts master\` in the usage)`);
      return 2;
  }
}
