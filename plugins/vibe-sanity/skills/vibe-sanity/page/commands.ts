/**
 * Commands that work on a run folder: init, validate, set, run, attach,
 * import, report, and serve / render of a run. Each takes parsed arguments
 * and returns an exit code, so tests can call them directly.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { keyId, type PageState, parsePageState, parseResults, renderHtml, resolvePath } from "./checklist.ts";
import { commitExists, dirtyBeside, type GitState, gitState, gitStateOrNone, isAncestor, pathsDirty, repoName, resolveRef } from "./git.ts";
import { checkCarried } from "./carry.ts";
import { findMaster } from "./master.ts";
import { blockedReasons, masterProblems, masterStartMissing, stampTicks } from "./master-check.ts";
import { addMaster, promote } from "./master-run.ts";
import { openPrNumber } from "./prhost.ts";
import { buildRelease, findSources } from "./release.ts";
import { type MasterStart, type ReleaseStart, storeFor } from "./history.ts";
import { redact } from "./redact.ts";
import {
  allRunItems,
  buildReport,
  EVIDENCE_KINDS,
  EVIDENCE_ORIGINS,
  type Evidence,
  type EvidenceKind,
  type EvidenceOrigin,
  loadRun,
  newRun,
  pageStateForRun,
  type Report,
  reportMarkdown,
  requestLine,
  type Run,
  type RunItem,
  runFolderName,
  runKey,
  runToChecklist,
  sha256File,
  STATUSES,
  type Status,
  validateRun,
} from "./run.ts";
import { openInBrowser, restartCommand, servePage } from "./server.ts";

export const RUNS_DIR = ".vibe-sanity/runs";

export interface Args {
  positional: string[];
  flags: Record<string, string | true>;
  /** Every value of each valued flag, in order (`flags` keeps the last). */
  all: Record<string, string[]>;
  /** Everything after a bare `--`. */
  rest: string[];
}

/** `optional` flags take the next token only when it does not start with `--`; else they are `true`. */
export function parseArgs(argv: string[], valued: string[], optional: string[] = []): Args {
  const out: Args = { positional: [], flags: {}, all: {}, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out.rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (valued.includes(name)) {
        const v = argv[++i] ?? "";
        out.flags[name] = v;
        (out.all[name] ??= []).push(v);
      } else if (optional.includes(name)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          out.flags[name] = next;
          (out.all[name] ??= []).push(next);
          i++;
        } else out.flags[name] = true;
      } else out.flags[name] = true;
    } else out.positional.push(a);
  }
  return out;
}

const str = (args: Args, name: string): string | undefined => {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
};

/** A run folder from a path to it or to its run.json. */
export function runDir(path: string): string {
  const full = resolve(path);
  return basename(full) === "run.json" ? dirname(full) : full;
}

export function readRaw(dir: string): Run {
  const file = join(dir, "run.json");
  if (!existsSync(file)) throw new Error(`No run.json in ${dir}; start one with \`cli.ts init\``);
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Every carried-item problem for a run in `dir`: checked against the history
 * store, and against uncommitted changes under the item's paths. Runs for a
 * release run, a run with a carried item, or a run whose name has a start in
 * the store; [] for any other run.
 */
export function carriedProblems(dir: string, run: Run): string[] {
  if (run.since === undefined && !allRunItems(run).some((i) => i.carried !== undefined) && !hasStart(dir)) return [];
  try {
    const { root } = gitStateOrNone(dir);
    if (!root) return ["this is a release run or carries a check, but it is not inside a git repo; carried items cannot be checked"];
    const store = storeFor(root);
    const name = basename(dir);
    const problems = checkCarried(run, name, root, store);
    const start = store.readStart(name);
    for (const it of allRunItems(run).filter((i) => i.carried !== undefined)) {
      const saved = start?.checks.find((c) => c.id === it.id)?.paths ?? [];
      if (pathsDirty(root, saved) !== false || pathsDirty(root, it.paths ?? []) !== false) {
        problems.push(`item ${it.id}: carried, but there are uncommitted changes under its paths; run it again`);
      }
    }
    return problems;
  } catch (e) {
    return [`carried items could not be checked: ${(e as Error).message}`];
  }
}

/** Whether the store holds a release run's start under this run's folder name. False on any doubt about the repo. */
function hasStart(dir: string): boolean {
  try {
    const { root } = gitStateOrNone(dir);
    return storeFor(root).readStart(basename(dir)) !== undefined;
  } catch {
    return false;
  }
}

/** The master rules for a run in `dir`; [] for a run that never joined a master checklist. */
function masterRunProblems(dir: string, run: Run): string[] {
  try {
    const { root } = gitStateOrNone(dir);
    return masterProblems(dir, run, storeFor(root), root);
  } catch (e) {
    return run.master ? [`master items could not be checked: ${(e as Error).message}`] : [];
  }
}

/** What only the store and git can tell: the carry-over rules and the master rules. */
function runProblems(dir: string, run: Run): string[] {
  return [...carriedProblems(dir, run), ...masterRunProblems(dir, run)];
}

/** `loadRun`, then the carry-over and master checks; throws with every problem listed. */
export function loadRunChecked(dir: string): Run {
  const run = loadRun(dir);
  const problems = runProblems(dir, run);
  if (problems.length) {
    throw new Error(`${join(dir, "run.json")} is not valid (${problems.length} problem${problems.length > 1 ? "s" : ""}):\n  - ${problems.join("\n  - ")}`);
  }
  return run;
}

export function writeRaw(dir: string, run: Run): void {
  writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2) + "\n");
}

function findItem(run: Run, id: string) {
  const item = allRunItems(run).find((i) => i.id === id);
  if (!item) throw new Error(`No item "${id}". Items: ${allRunItems(run).map((i) => i.id).join(", ") || "none yet"}`);
  return item;
}

function itemProblems(run: Run, dir: string, id: string): string[] {
  const schema = validateRun(run, { dir }).filter((p) => p.startsWith(`item ${id}:`) || p.startsWith(`item ${id} `));
  return [...schema, ...masterRunProblems(dir, run).filter((p) => p.startsWith(`master item ${id}:`))];
}

/** The person's saved state, keyed by item id; an older positional file is mapped through `run`. */
function readState(dir: string, run?: Run): PageState {
  let state: PageState;
  try {
    state = parsePageState(JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8"))) ?? {};
  } catch {
    return {};
  }
  return run ? pageStateForRun(run, state) : state;
}

// ---------- init ----------

/** Removes what a run whose run.json is gone left behind: its ticks and report are not the new run's. Evidence stays. */
function dropLeftovers(dir: string): void {
  for (const file of ["page-state.json", "report.md", "finished"]) rmSync(join(dir, file), { force: true });
}

/** `--repo` values: a plain one is the repo dir; `name=dir` ones map a master repo name to a checkout. */
export function repoFlags(args: Args): { dir?: string; given: Record<string, string> } {
  let dir: string | undefined;
  const given: Record<string, string> = {};
  for (const v of args.all.repo ?? []) {
    const i = v.indexOf("=");
    if (i > 0) given[v.slice(0, i)] = resolve(v.slice(i + 1));
    else dir = v;
  }
  return { dir, given };
}

/** What init needs to join a master: its path and the checkouts the person named. */
interface MasterJoin {
  path: string;
  given: Record<string, string>;
}

/** The note init prints about a joined master: item count, and each repo that is unknown or dirty. */
function masterNotes(run: Run, path: string, dir: string): string[] {
  const m = run.master!;
  const lines = [`Master checklist: ${m.ids.length} items from ${path}`];
  for (const [name, st] of Object.entries(m.repos)) {
    if (st.commit === undefined) {
      lines.push(`  ${name}: no known checkout; master items using it can't pass. Fix: master link --checkout in that repo, or --repo ${name}=<dir>`);
    } else if (st.dirty) {
      // This repo is read again when items run; another is as recorded until refreshed.
      lines.push(name === m.repo
        ? `  ${name}: has uncommitted changes; commit them before the verifier runs`
        : `  ${name}: has uncommitted changes; commit them there, then \`master refresh ${dir}\``);
    }
  }
  return lines;
}

/** Creates the run folder for the current branch and commit, and prints its path. */
export async function cmdInit(args: Args): Promise<number> {
  const { dir: repoDir, given } = repoFlags(args);
  const g = gitState(repoDir ?? process.cwd());

  let join_: MasterJoin | undefined;
  let found: string | null = null;
  const flag = args.flags.master;
  try {
    found = findMaster(g.root, { flag: typeof flag === "string" ? flag : undefined, env: process.env });
  } catch (e) {
    if (flag !== undefined) {
      console.error((e as Error).message);
      return 1;
    }
  }
  if (flag !== undefined) {
    if (found === null) {
      console.error("no master checklist found: pass --master <path>, or add vibe-sanity.master.json at the repo root");
      return 1;
    }
    // Read and check the file before anything is made.
    try {
      addMaster(newRun({ title: "", branch: g.branch, commit: g.commit, dirty: g.dirty }), found, g.root, given);
    } catch (e) {
      console.error((e as Error).message);
      return 1;
    }
    join_ = { path: found, given };
  }

  if (args.flags.since !== undefined) return initRelease(args, g, join_, found);
  const root = join(g.root, ".vibe-sanity");
  const name = runFolderName(g.branch, g.commit);
  const dir = join(g.root, RUNS_DIR, name);
  if (join_ && existsSync(join(dir, "run.json"))) {
    console.error(`run.json already exists for ${g.branch} at ${g.commit.slice(0, 7)}; remove ${dir} to start a run with the master checklist there`);
    return 1;
  }
  const existed = existsSync(dir);
  mkdirSync(join(dir, "evidence"), { recursive: true });
  // Runs stay out of git unless a team decides otherwise.
  if (!existsSync(join(root, ".gitignore"))) writeFileSync(join(root, ".gitignore"), "*\n");
  if (existsSync(join(dir, "run.json"))) {
    console.log(dir);
    console.error(`(run.json already exists for ${g.branch} at ${g.commit.slice(0, 7)}; using it)`);
    return 0;
  }
  const title = str(args, "title") ?? `${g.branch} — verification`;
  dropLeftovers(dir);
  let run = newRun({ title, branch: g.branch, commit: g.commit, dirty: g.dirty });
  if (join_) {
    const store = storeFor(g.root);
    try {
      let start: MasterStart;
      ({ run, start } = addMaster(run, join_.path, g.root, join_.given));
      store.writeMasterStart(name, start);
      writeRaw(dir, run);
    } catch (e) {
      if (existed) rmSync(join(dir, "run.json"), { force: true });
      else rmSync(dir, { recursive: true, force: true });
      try {
        store.removeMasterStart(name);
      } catch {
        // Nothing more to take back.
      }
      console.error(`Run not started: ${(e as Error).message}`);
      return 1;
    }
  } else {
    if (found) run.master_ref = { path: found };
    // A master start left by a removed run of this name is not this run's.
    storeFor(g.root).removeMasterStart(name);
    writeRaw(dir, run);
  }
  console.log(dir);
  if (join_) console.error(masterNotes(run, join_.path, dir).join("\n"));
  if (g.dirty) console.error("Note: the tree has uncommitted changes; the report will say so.");
  return 0;
}

/**
 * init --since <ref>: a release run filled from the saved runs of the PRs
 * merged in <ref>..HEAD. Checks the ref before making any folder.
 */
async function initRelease(args: Args, g: GitState, master?: MasterJoin, found?: string | null): Promise<number> {
  const ref = str(args, "since") ?? "";
  if (!ref) {
    console.error("--since needs a git ref, for example the last release tag");
    return 1;
  }
  const since = resolveRef(g.root, ref);
  if (!since || !commitExists(g.root, since)) {
    console.error(`--since ${ref} is not a commit in this repo`);
    return 1;
  }
  if (!isAncestor(g.root, since, g.commit)) {
    console.error(`--since ${ref} (${since.slice(0, 7)}) is not an ancestor of HEAD; give a ref this branch was built on`);
    return 1;
  }
  const name = runFolderName(g.branch, g.commit);
  const dir = join(g.root, RUNS_DIR, name);
  if (existsSync(join(dir, "run.json"))) {
    console.error(`run.json already exists for ${g.branch} at ${g.commit.slice(0, 7)}; remove ${dir} to start a release run there`);
    return 1;
  }
  const store = storeFor(g.root);
  const sources = await findSources(g.root, since, g.commit, store, process.env);

  // The start goes to the store before run.json is written, and any failure
  // takes back what this call made: never a run whose start is missing.
  const existed = existsSync(dir);
  let run: Run;
  let start: ReleaseStart;
  try {
    mkdirSync(join(dir, "evidence"), { recursive: true });
    const root = join(g.root, ".vibe-sanity");
    if (!existsSync(join(root, ".gitignore"))) writeFileSync(join(root, ".gitignore"), "*\n");
    const title = str(args, "title") ?? `${g.branch} — release since ${ref}`;
    const base = newRun({ title, branch: g.branch, commit: g.commit, dirty: g.dirty });
    ({ run, start } = buildRelease(base, dir, ref, sources, g.root));
    if (master) {
      let mstart: MasterStart;
      ({ run, start: mstart } = addMaster(run, master.path, g.root, master.given));
      store.writeMasterStart(name, mstart);
    } else {
      if (found) run.master_ref = { path: found };
      store.removeMasterStart(name);
    }
    store.writeStart(name, start);
    dropLeftovers(dir);
    writeRaw(dir, run);
  } catch (e) {
    if (existed) {
      rmSync(join(dir, "run.json"), { force: true });
      rmSync(join(dir, "evidence", "carried"), { recursive: true, force: true });
    } else rmSync(dir, { recursive: true, force: true });
    try {
      store.removeStart(name);
      store.removeMasterStart(name);
    } catch {
      // Nothing more to take back.
    }
    console.error(`Release run not started: ${(e as Error).message}`);
    return 1;
  }

  console.log(dir);
  const lines = [`Release run since ${ref} (${since.slice(0, 7)}). ${sources.hostNote}.`];
  if (sources.prs.length === 0) lines.push("No PRs found in the range.");
  for (const pr of sources.prs) {
    const used = sources.runs.filter((r) => r.pr === pr).map((r) => r.name);
    const named = pr.title === pr.branch ? pr.branch : `${pr.title} (${pr.branch})`;
    const head = pr.number !== undefined ? `PR #${pr.number}: ${named}` : pr.branch;
    lines.push(`  ${head}: ${used.length ? `saved runs ${used.join(", ")}` : "no saved runs"}`);
  }
  const carried = start.checks.filter((c) => c.carried).length;
  lines.push(`Carried ${carried} of ${start.checks.length} checks; ${start.checks.length - carried} to run again.`);
  if (sources.unmatched.length === 0) lines.push("Commits not matched to a PR: none.");
  else lines.push(`Commits not matched to a PR (${sources.unmatched.length}):`, ...sources.unmatched.map((u) => `  ${u}`));
  if (master) lines.push(...masterNotes(run, master.path, dir));
  console.error(lines.join("\n"));
  if (g.dirty) console.error("Note: the tree has uncommitted changes; the report will say so.");
  return 0;
}

// ---------- validate ----------

export function cmdValidate(args: Args): number {
  const dir = runDir(args.positional[0] ?? ".");
  const raw = readRaw(dir);
  const problems = validateRun(raw, { dir });
  if (!problems.length) problems.push(...runProblems(dir, raw));
  if (!problems.length) {
    console.log(`${join(dir, "run.json")}: valid`);
    return 0;
  }
  console.error(`${join(dir, "run.json")}: ${problems.length} problem${problems.length > 1 ? "s" : ""}\n  - ${problems.join("\n  - ")}`);
  return 1;
}

// ---------- set ----------

/** Sets an item's status and note; refuses a status the item's evidence can't support. */
export function cmdSet(args: Args): number {
  const [path, id, status] = args.positional;
  if (!path || !id || !status) throw new Error("usage: cli.ts set <run> <item-id> <status> [--note <text>]");
  if (!STATUSES.includes(status as Status)) throw new Error(`status must be one of ${STATUSES.join(", ")}`);
  const dir = runDir(path);
  const run = readRaw(dir);
  const item = findItem(run, id);
  item.status = status as Status;
  const note = str(args, "note");
  if (note !== undefined) item.note = redact(note);
  const problems = itemProblems(run, dir, id);
  if (problems.length) {
    console.error(`Not saved:\n  - ${problems.join("\n  - ")}`);
    return 1;
  }
  writeRaw(dir, run);
  console.log(`${id}: ${status}`);
  return 0;
}

// ---------- add ----------

/**
 * Adds an item the verifier tripped over ("Found while verifying") or the
 * reviewer found by reading ("Found in review"). Plain review items are the
 * reviewer's to write in run.json; this never changes an existing item.
 */
export function cmdAdd(args: Args): number {
  const [path] = args.positional;
  const id = str(args, "id");
  const text = str(args, "text");
  const section = str(args, "section");
  if (!path || !id || !text || !section) {
    throw new Error('usage: cli.ts add <run> --section <heading> --id <id> --text <text> [--surface ui|api|cli|other] [--origin found-while-verifying|found-in-review]');
  }
  const itemOrigin = str(args, "origin") ?? "found-while-verifying";
  if (!["found-while-verifying", "found-in-review"].includes(itemOrigin)) {
    throw new Error("--origin must be found-while-verifying or found-in-review; review items go in run.json");
  }
  const dir = runDir(path);
  const run = readRaw(dir);
  if (allRunItems(run).some((i) => i.id === id)) throw new Error(`An item "${id}" already exists`);
  let sec = run.sections.find((s) => s.heading.toLowerCase() === section.toLowerCase());
  if (!sec) {
    sec = { heading: section, items: [] };
    run.sections.push(sec);
  }
  const surface = str(args, "surface");
  sec.items.push({
    id,
    text: redact(text),
    origin: itemOrigin as "found-while-verifying" | "found-in-review",
    ...(surface ? { surface: surface as "ui" } : {}),
    evidence: [],
  });
  const problems = itemProblems(run, dir, id);
  if (problems.length) {
    console.error(`Not added:\n  - ${problems.join("\n  - ")}`);
    return 1;
  }
  writeRaw(dir, run);
  console.log(`Added ${id} to "${sec.heading}". Add its evidence, then set its status.`);
  return 0;
}

// ---------- evidence ----------

/** Evidence stamped with HEAD; in a master run, the master file alone uncommitted doesn't count as dirty. */
function evidenceFor(dir: string, fields: Omit<Evidence, "commit" | "dirty">): Evidence {
  const g = gitStateOrNone(dir);
  let masterPath: string | undefined;
  try {
    masterPath = readRaw(dir).master?.path;
  } catch {
    // No readable run: plain dirtiness.
  }
  const dirty = g.dirty && (masterPath === undefined || !g.root || dirtyBeside(g.root, masterPath));
  return { ...fields, commit: g.commit, ...(dirty ? { dirty: true } : {}) };
}

/** Adds evidence to an item, or prints it when no item is named. Refuses evidence that is itself invalid. */
function addEvidence(dir: string, id: string | undefined, e: Evidence): boolean {
  if (!id) {
    console.log(JSON.stringify(e, null, 2));
    return true;
  }
  const run = readRaw(dir);
  const item = findItem(run, id);
  item.evidence.push(e);
  const prefix = `item ${id} evidence ${item.evidence.length}:`;
  const problems = validateRun(run, { dir }).filter((p) => p.startsWith(prefix));
  if (problems.length) {
    console.error(`Not added:\n  - ${problems.join("\n  - ")}`);
    return false;
  }
  writeRaw(dir, run);
  return true;
}

/** A free file name in the run's evidence folder. */
function evidencePath(dir: string, name: string): string {
  mkdirSync(join(dir, "evidence"), { recursive: true });
  const ext = extname(name);
  const stem = basename(name, ext).replace(/[^\w.-]+/g, "-").slice(0, 60) || "file";
  let rel = `evidence/${stem}${ext}`;
  for (let n = 2; existsSync(join(dir, rel)); n++) rel = `evidence/${stem}-${n}${ext}`;
  return rel;
}

/** Copies a file into the run's evidence folder (unless it is already there) and hashes it. */
function takeFile(dir: string, file: string): { path: string; sha256: string; copied: boolean } {
  const src = resolve(file);
  if (!existsSync(src) || !statSync(src).isFile()) throw new Error(`No file ${file}`);
  const evidenceDir = resolve(dir, "evidence");
  const rel = src.startsWith(evidenceDir + "/") ? src.slice(resolve(dir).length + 1) : evidencePath(dir, basename(src));
  if (!src.startsWith(evidenceDir + "/")) copyFileSync(src, join(dir, rel));
  return { path: rel, sha256: sha256File(join(dir, rel)), copied: !src.startsWith(evidenceDir + "/") };
}

function origin(args: Args, fallback: EvidenceOrigin): EvidenceOrigin {
  const o = str(args, "origin") ?? fallback;
  if (!EVIDENCE_ORIGINS.includes(o as EvidenceOrigin)) throw new Error(`--origin must be one of ${EVIDENCE_ORIGINS.join(", ")}`);
  return o as EvidenceOrigin;
}

/**
 * Runs a command and keeps what it printed as evidence, so the agent quotes
 * the real output instead of describing it. The full output (redacted) goes
 * to a log file in the run; the evidence carries its tail.
 */
export function cmdRun(args: Args): number {
  const [path] = args.positional;
  if (!path || !args.rest.length) {
    throw new Error("usage: cli.ts run <run> [--item <id>] [--kind command|test] [--summary <text>] -- <command> [args...]");
  }
  const dir = runDir(path);
  const kind = (str(args, "kind") ?? "command") as EvidenceKind;
  if (!["command", "test"].includes(kind)) throw new Error("--kind must be command or test");
  const [cmd, ...cmdArgs] = args.rest;
  const started = Date.now();
  const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd: process.cwd() });
  const ms = Date.now() - started;
  const exit = r.error ? 127 : r.status ?? 1;
  const commandLine = redact(args.rest.map((a) => (/^[\w./:=@%+-]+$/.test(a) ? a : JSON.stringify(a))).join(" "));
  const output = redact(
    [r.stdout?.trim() ? r.stdout.trimEnd() : "", r.stderr?.trim() ? `--- stderr ---\n${r.stderr.trimEnd()}` : "", r.error ? String(r.error) : ""]
      .filter(Boolean).join("\n"),
  );
  process.stdout.write(output ? output + "\n" : "");
  const rel = evidencePath(dir, `${kind}-${basename(cmd)}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.log`);
  writeFileSync(join(dir, rel), `$ ${commandLine}\n# exit ${exit}, ${ms} ms, in ${process.cwd()}\n\n${output}\n`);
  const tail = output.split("\n").slice(-30).join("\n");
  const e = evidenceFor(dir, {
    kind,
    origin: origin(args, "verifier"),
    summary: str(args, "summary") ?? `exit ${exit}: ${commandLine}`.slice(0, 160),
    command: commandLine,
    exit_code: exit,
    path: rel,
    sha256: sha256File(join(dir, rel)),
    ...(tail ? { text: tail } : {}),
  });
  if (!addEvidence(dir, str(args, "item"), e)) return 1;
  console.error(`[vibe-sanity] exit ${exit}; log ${rel}${str(args, "item") ? ` added to ${str(args, "item")}` : ""}`);
  return exit;
}

/** Adds a file (copied into the run) or a piece of text as evidence. */
export function cmdAttach(args: Args): number {
  const [path] = args.positional;
  const kind = str(args, "kind") as EvidenceKind;
  const id = str(args, "item");
  const summary = str(args, "summary");
  if (!path || !kind || !id || !summary) {
    throw new Error("usage: cli.ts attach <run> --item <id> --kind <kind> --summary <text> (--path <file> | --text <text>) [--origin verifier]");
  }
  if (!EVIDENCE_KINDS.includes(kind)) throw new Error(`--kind must be one of ${EVIDENCE_KINDS.join(", ")}`);
  if (kind === "command") throw new Error("command evidence comes from `cli.ts run -- <command>`, which records the real output");
  const dir = runDir(path);
  const file = str(args, "path");
  const text = str(args, "text");
  if (!file && !text) throw new Error("give --path <file> or --text <text>");
  const taken = file ? takeFile(dir, file) : undefined;
  const e = evidenceFor(dir, {
    kind,
    origin: origin(args, "verifier"),
    summary: redact(summary),
    ...(taken ? { path: taken.path, sha256: taken.sha256 } : {}),
    ...(text ? { text: redact(text) } : {}),
  });
  if (!addEvidence(dir, id, e)) {
    if (taken?.copied) rmSync(join(dir, taken.path));
    return 1;
  }
  console.log(`${id}: added ${kind}${e.path ? ` ${e.path}` : ""}`);
  return 0;
}

/**
 * Brings in a results array, the format the runner writes (match, status,
 * note, evidence, gif, video): recordings are copied into the run and hashed,
 * step logs become log evidence, and the status and note are set.
 */
export function cmdImport(args: Args): number {
  const [path, resultsFile] = args.positional;
  if (!path || !resultsFile) throw new Error("usage: cli.ts import <run> <results.json> [--origin runner]");
  const dir = runDir(path);
  const run = readRaw(dir);
  const entries = parseResults(JSON.parse(readFileSync(resultsFile, "utf8")));
  const from = origin(args, "runner");
  const items = allRunItems(run);
  const touched: string[] = [];
  const problems: string[] = [];
  for (const r of entries) {
    const needle = r.match.toLowerCase();
    const hits = items.filter((i) => i.id === r.match || i.text.toLowerCase().includes(needle));
    if (hits.length !== 1) {
      problems.push(`"${r.match}" matched ${hits.length} items`);
      continue;
    }
    const item = hits[0];
    if (!STATUSES.includes(r.status as Status)) {
      problems.push(`"${r.match}": status ${r.status} is not a run status`);
      continue;
    }
    for (const key of ["gif", "video"] as const) {
      if (!r[key]) continue;
      const file = resolvePath(r[key]!, dirname(resolve(resultsFile)), homedir());
      const { path: rel, sha256 } = takeFile(dir, file);
      item.evidence.push(evidenceFor(dir, { kind: "recording", origin: from, summary: `recording (${key})`, path: rel, sha256 }));
    }
    if (r.evidence?.trim()) {
      item.evidence.push(evidenceFor(dir, { kind: "log", origin: from, summary: "steps the runner took", text: redact(r.evidence) }));
    }
    item.status = r.status as Status;
    if (r.note) item.note = redact(r.note);
    touched.push(item.id);
  }
  writeRaw(dir, run);
  console.log(`Imported ${touched.length} result${touched.length === 1 ? "" : "s"}: ${touched.join(", ")}`);
  const invalid = touched.flatMap((id) => itemProblems(run, dir, id));
  for (const p of [...problems, ...invalid]) console.error(`  - ${p}`);
  return problems.length || invalid.length ? 1 : 0;
}

// ---------- report, serve, render ----------

/** The name of the repo a run folder is in, or undefined outside a repo. */
export function repoOf(dir: string): string | undefined {
  try {
    return repoName(gitState(dir).root);
  } catch {
    return undefined;
  }
}

/** What a report needs from the disk and git, read now: a repo can move while the page is open. */
export function reportOpts(dir: string, run: Run, repo?: string) {
  const { root } = gitStateOrNone(dir);
  return {
    repo,
    root,
    blocked: (item: RunItem, tick?: { commit?: string }) => blockedReasons(run, item, root, tick),
    startMissing: masterStartMissing(dir, run),
  };
}

/** Writes report.md. `known` saves the git lookups when the caller has them. */
/** `repo` may be passed in, looked up once; git state is always read now, so the report notes a moved HEAD. */
function writeReport(dir: string, run: Run, state: PageState, known?: { repo?: string }): string {
  const g = gitStateOrNone(dir);
  const repo = known ? known.repo : repoOf(dir);
  const md = reportMarkdown(buildReport(run, state, g.commit, g.dirty, reportOpts(dir, run, repo)));
  writeFileSync(join(dir, "report.md"), md);
  return md;
}

/**
 * Copies a run into the history store, after checking it again: run.json may
 * have changed since it was loaded. Returns the warning text on failure, else null.
 */
export function saveToHistory(dir: string): string | null {
  try {
    loadRunChecked(dir);
    const { root } = gitStateOrNone(dir);
    if (!root) return "not inside a git repo";
    storeFor(root).save(dir);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

function saveOrWarn(dir: string): void {
  const warning = saveToHistory(dir);
  if (warning) console.error(`Note: run not saved to history: ${warning}`);
}

export function cmdHistory(args: Args): number {
  const [sub, target] = args.positional;
  if (sub === "save" && target) {
    const dir = runDir(target);
    loadRunChecked(dir);
    const warning = saveToHistory(dir);
    if (warning) {
      console.error(`Run not saved to history: ${warning}`);
      return 1;
    }
    console.log(`Saved ${basename(dir)} to history.`);
    return 0;
  }
  if (sub === "list") {
    const { root } = gitStateOrNone(process.cwd());
    const runs = root ? storeFor(root).list() : [];
    if (!runs.length) {
      console.log("No saved runs for this repo.");
      return 0;
    }
    for (const r of runs) {
      console.log(`${r.name}  ${r.branch}  ${r.commit.slice(0, 7)}  ${r.title}${r.release ? " (release)" : ""}`);
    }
    return 0;
  }
  console.error("Usage: history save <run> | history list");
  return 2;
}

export function cmdReport(args: Args): number {
  const dir = runDir(args.positional[0] ?? ".");
  const run = loadRunChecked(dir);
  const md = writeReport(dir, run, readState(dir, run));
  saveOrWarn(dir);
  process.stdout.write(md);
  console.error(`\nWrote ${join(dir, "report.md")}`);
  return 0;
}

export function isRunPath(path: string): boolean {
  const full = resolve(path);
  return basename(full) === "run.json" || (existsSync(full) && statSync(full).isDirectory());
}

/** The line serve prints when it ends. Carried checks count as passed; after-release checks are named apart. */
export function serveSummary(how: "done" | "timeout", c: Report["counts"], reportPath: string): string {
  const passed = c.carried ? `${c.passed + c.carried} passed (${c.carried} carried over)` : `${c.passed} passed`;
  const later = c.after_release ? ` · ${c.after_release} after release` : "";
  return `${how === "done" ? "Done" : "Timed out"}: ${c.failed} failed, ${c.needs_person} need a person, ${passed}, ${c.skipped} skipped${later}. Report: ${reportPath}`;
}

/** What `serve` prints for the agent when the person asked for Not covered entries. */
export function requestedLines(requested: Report["requested"]): string[] {
  if (!requested.length) return [];
  return [
    `Requested, not covered yet (${requested.length}): turn these into checks, verify them, then serve this run again.`,
    ...requested.map(requestLine),
  ];
}

/** What serving.json holds while a run is served. The url is empty until the server listens. */
interface Serving {
  pid: number;
  url: string;
  started_at: string;
}

const readServing = (file: string): Serving | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether a live process claims to serve the run in `dir`. */
export function beingServed(dir: string): boolean {
  const info = readServing(join(dir, "serving.json"));
  return info !== null && alive(info.pid);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The server serving.json names, when it is alive and serves this run (its
 * ping names the same key); null when the file is stale. A server still
 * starting (no url yet) is waited for.
 */
async function liveServer(file: string, key: string): Promise<Serving | null> {
  let info = readServing(file);
  for (let waited = 0; info && !info.url && alive(info.pid) && waited < 15_000; waited += 100) {
    await sleep(100);
    info = readServing(file);
  }
  if (!info?.url || !alive(info.pid)) return null;
  try {
    const r = await fetch(new URL("ping", info.url), { signal: AbortSignal.timeout(2000) });
    const body = r.ok ? await r.json() : null;
    return body?.key === keyId(key) ? info : null;
  } catch {
    return null;
  }
}

/**
 * Claims serving.json for this process before the server starts, so two
 * serves started together can't both run: the file is created only if it
 * doesn't exist. A live server for this run wins; a stale file is replaced.
 */
async function claimServing(file: string, key: string): Promise<Serving | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, url: "", started_at: new Date().toISOString() }, null, 2) + "\n", { flag: "wx" });
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const seen = existsSync(file) ? readFileSync(file, "utf8") : "";
    const live = await liveServer(file, key);
    if (live) return live;
    // Stale. Remove it only if nobody replaced it meanwhile.
    if (existsSync(file) && readFileSync(file, "utf8") === seen) rmSync(file, { force: true });
  }
  throw new Error(`Could not claim ${file}: another serve keeps replacing it`);
}

/** The run's title and storage key for messages, without validating the run. */
function rawTitleAndKey(dir: string): { title: string; key: string } {
  try {
    const raw = readRaw(dir);
    return { title: raw.title || basename(dir), key: runKey(dir, raw) };
  } catch {
    return { title: basename(dir), key: runKey(dir, { created_at: "" }) };
  }
}

export async function cmdServeRun(args: Args, agent: string): Promise<number> {
  const dir = runDir(args.positional[0]);
  const servingFile = join(dir, "serving.json");
  // One server per run: a second one would save over the first's ticks.
  const { title, key } = rawTitleAndKey(dir);
  const live = existsSync(dir) ? await claimServing(servingFile, key) : null;
  if (live) {
    console.log(`Already serving ${title} at ${live.url}`);
    if (!args.flags["no-open"]) openInBrowser(live.url);
    return 0;
  }
  // Only this process's own file is removed: never another serve's.
  const cleanup = () => {
    if (readServing(servingFile)?.pid === process.pid) rmSync(servingFile, { force: true });
  };
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await serveRun(dir, args, agent, servingFile);
  } finally {
    cleanup();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function serveRun(dir: string, args: Args, agent: string, servingFile: string): Promise<number> {
  let run = loadRunChecked(dir);
  // Looked up once: each save would otherwise spawn git.
  const g = gitStateOrNone(dir);
  const repo = repoOf(dir);
  // Looked up once, from GitHub or Bitbucket: the line above the title names the PR when there is one.
  const pr = (await openPrNumber(dir, run.branch)) ?? undefined;
  // run.json can change while the page is open (a verify round adds items and
  // sets statuses), so every report and page load reads it again when the
  // file changed. While it is mid-edit or invalid, the last valid version stands.
  const runFile = join(dir, "run.json");
  const noted = new Set<string>();
  let seen = "";
  let valid = true;
  const reread = (): Run | null => {
    let stamp = "";
    try {
      const st = statSync(runFile);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      // Gone: loadRunChecked says so below.
    }
    if (stamp && stamp === seen) return valid ? run : null;
    seen = stamp;
    try {
      run = loadRunChecked(dir);
      valid = true;
      return run;
    } catch (e) {
      valid = false;
      const first = (e as Error).message.split("\n")[0];
      if (!noted.has(first)) {
        noted.add(first);
        console.error(`Note: run.json is not valid right now; the report uses the last valid version: ${first}`);
      }
      return null;
    }
  };
  reread();
  const current = () => reread() ?? run;
  // A run is its folder and when it began. A folder removed, or made again for
  // another run, must not get this run's ticks. While run.json is mid-edit
  // (unreadable), nothing says it was replaced.
  const began = run.created_at;
  const gone = (): boolean => {
    if (!existsSync(runFile)) return true;
    try {
      return readRaw(dir).created_at !== began;
    } catch {
      return false;
    }
  };
  const { how } = await servePage({
    list: runToChecklist(run, dir, g.commit, { repo, pr }),
    reload: () => {
      const fresh = reread();
      return fresh ? runToChecklist(fresh, dir, g.commit, { repo, pr }) : null;
    },
    agent,
    gone,
    initial: readState(dir, run),
    port: str(args, "port") !== undefined ? Number(str(args, "port")) : undefined,
    open: !args.flags["no-open"],
    timeoutHours: Number(str(args, "timeout-hours") ?? 12),
    banner: [`Report: ${join(dir, "report.md")}`],
    restart: restartCommand(resolve(dir), ["--agent", agent]),
    onListen: (url) => {
      const prior = readServing(servingFile);
      const info: Serving = { pid: process.pid, url, started_at: prior?.started_at ?? new Date().toISOString() };
      writeFileSync(servingFile, JSON.stringify(info, null, 2) + "\n");
    },
    save: async (state, finished) => {
      // Keyed by item id; a page still sending positions (an old tab) is mapped.
      const fresh = current();
      // A master item's tick holds on the commit it was made on: HEAD now, for a new one.
      const byId = stampTicks(fresh, pageStateForRun(fresh, state), readState(dir, fresh), gitStateOrNone(dir).commit);
      writeFileSync(join(dir, "page-state.json"), JSON.stringify({ ...byId }, null, 2));
      if (finished) writeFileSync(join(dir, "finished"), new Date().toISOString() + "\n");
      writeReport(dir, fresh, byId, { repo });
      if (finished) {
        // After the report: promoting may change a file in this repo.
        const master = fresh.master?.path ?? fresh.master_ref?.path;
        try {
          if (master) promote(dir, fresh, byId, master, g.root, pr);
        } catch (e) {
          console.error(`Note: nothing was promoted to the master checklist: ${(e as Error).message}`);
        }
        saveOrWarn(dir);
      }
    },
  });
  if (how === "gone") {
    console.error(`Stopped serving ${dir}: its run folder was removed or replaced by another run; nothing more was saved.`);
    return 1;
  }
  const end = gitStateOrNone(dir);
  const last = current();
  const rep = buildReport(last, readState(dir, last), end.commit, end.dirty, reportOpts(dir, last));
  console.log([serveSummary(how, rep.counts, join(dir, "report.md")), ...requestedLines(rep.requested)].join("\n"));
  return 0;
}

export async function cmdRenderRun(args: Args, agent: string): Promise<number> {
  const dir = runDir(args.positional[0]);
  const run = loadRunChecked(dir);
  const g = gitStateOrNone(dir);
  const output = resolve(str(args, "output") ?? join(dir, "page.html"));
  writeFileSync(output, renderHtml(runToChecklist(run, dir, g.commit, { repo: repoOf(dir), pr: (await openPrNumber(dir, run.branch)) ?? undefined }), { agent }));
  console.log(`Wrote ${output}`);
  if (!args.flags["no-open"]) openInBrowser(output);
  return 0;
}
