/**
 * The history store: snapshots of finished runs, kept outside the repo so a
 * later release run can start from the checks and results they hold.
 *
 *   <dataRoot>/repos/<repo id>/runs/<run folder name>/{run.json,page-state.json,evidence/}
 *   <dataRoot>/repos/<repo id>/starts/<release run folder name>.json
 *   <dataRoot>/repos/<repo id>/starts/<run folder name>.master.json
 *
 * Everything goes through `HistoryStore`, so a shared store can replace the
 * local one later.
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parsePageState } from "./checklist.ts";
import type { PageState } from "./checklist.ts";
import { repoId } from "./git.ts";
import { allRunItems, pageStateForRun, runFolderName } from "./run.ts";
import type { MasterRepoState, Run, RunItem, Surface } from "./run.ts";

export interface SavedRunInfo {
  name: string;
  branch: string;
  commit: string;
  created_at: string;
  title: string;
  release: boolean;
  /** The commits its evidence was taken on. */
  checked_at: string[];
}

/** A saved check a release run copied in at the start. */
export interface StartCheck {
  id: string;
  source_run: string;
  saved_id: string;
  text: string;
  steps?: string[];
  paths?: string[];
  carried: boolean;
}

/** What `init --since` put in a release run, kept outside the run folder. */
export interface ReleaseStart {
  since: string;
  head: string;
  checks: StartCheck[];
}

/** What `init --master` put in a run, kept beside the release start. */
export interface MasterStart {
  path: string;
  sha256: string;
  repo: string;
  repos: Record<string, MasterRepoState>;
  /** `master_id` is the id in the master file, set only when the run renamed it. */
  items: {
    id: string;
    master_id?: string;
    text: string;
    steps?: string[];
    surface?: Surface;
    risk?: RunItem["risk"];
    repo?: string;
    uses?: string[];
  }[];
}

export interface HistoryStore {
  save(runDir: string): void;
  /** Oldest first by created_at. */
  list(): SavedRunInfo[];
  read(name: string): { run: Run; state: PageState; dir: string } | undefined;
  writeStart(runName: string, start: ReleaseStart): void;
  readStart(runName: string): ReleaseStart | undefined;
  /** Every release run's start, with when it was written, in ms. */
  starts(): { name: string; start: ReleaseStart; written: number }[];
  /** Forgets a release run's start; nothing happens when there is none. */
  removeStart(runName: string): void;
  writeMasterStart(runName: string, s: MasterStart): void;
  readMasterStart(runName: string): MasterStart | undefined;
  /** Forgets a run's master start; nothing happens when there is none. */
  removeMasterStart(runName: string): void;
}

/** Where the store lives: $VIBE_SANITY_DATA, else $XDG_DATA_HOME/vibe-sanity, else ~/.local/share/vibe-sanity. */
// Copies a folder tree. Used instead of Node's recursive copy, which on Linux
// with Node 22 aborts the whole process (instead of throwing) on a folder it
// can't read.
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dest = join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dest);
    else if (entry.isFile()) copyFileSync(src, dest);
  }
}

export function dataRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VIBE_SANITY_DATA) return env.VIBE_SANITY_DATA;
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "vibe-sanity");
  return join(env.HOME || homedir(), ".local", "share", "vibe-sanity");
}

export function storeFor(repoRoot: string, env: NodeJS.ProcessEnv = process.env): HistoryStore {
  return new LocalHistoryStore(join(dataRoot(env), "repos", repoId(repoRoot)));
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function readSavedRun(dir: string): Run | undefined {
  const raw = readJson(join(dir, "run.json")) as Run | undefined;
  return raw && typeof raw === "object" && Array.isArray(raw.sections) ? raw : undefined;
}

/**
 * Drops `person` evidence, which earlier versions wrote into snapshots for
 * each tick. A tick comes from page-state.json, which any process can write,
 * so it proves nothing to a later release run.
 */
function withoutPersonTicks(run: Run): Run {
  for (const item of allRunItems(run)) item.evidence = item.evidence.filter((e) => (e.kind as string) !== "person");
  return run;
}

export class LocalHistoryStore implements HistoryStore {
  private dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private runsDir(): string {
    return join(this.dir, "runs");
  }

  save(runDir: string): void {
    const run = readSavedRun(runDir);
    if (!run) throw new Error(`No readable run.json in ${runDir}; nothing to save`);
    const state = pageStateForRun(run, parsePageState(readJson(join(runDir, "page-state.json"))) ?? {});
    const name = runFolderName(run.branch, run.commit);
    const target = join(this.runsDir(), name);
    const temp = join(this.runsDir(), `.tmp-${name}-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(temp, { recursive: true });
      if (existsSync(join(runDir, "evidence"))) copyTree(join(runDir, "evidence"), join(temp, "evidence"));
      writeFileSync(join(temp, "page-state.json"), JSON.stringify(state, null, 2) + "\n");
      // run.json goes last: a folder with a run.json is a complete snapshot.
      writeFileSync(join(temp, "run.json"), JSON.stringify(run, null, 2) + "\n");
      rmSync(target, { recursive: true, force: true });
      renameSync(temp, target);
    } catch (e) {
      rmSync(temp, { recursive: true, force: true });
      throw e;
    }
    this.prune(run.branch);
  }

  /**
   * For each check id, keeps evidence files only in the newest snapshot of the
   * branch where it passed or was covered with evidence; deletes them from the
   * older snapshots. run.json files stay.
   */
  private prune(branch: string): void {
    const snaps = this.list()
      .filter((i) => i.branch === branch)
      .map((i) => ({ dir: join(this.runsDir(), i.name), run: readSavedRun(join(this.runsDir(), i.name)) }))
      .filter((s): s is { dir: string; run: Run } => s.run !== undefined);
    const newest = new Map<string, number>();
    snaps.forEach((s, idx) => {
      for (const sec of s.run.sections) {
        for (const it of sec.items) {
          if ((it.status === "pass" || it.status === "covered") && it.evidence.length > 0) newest.set(it.id, idx);
        }
      }
    });
    snaps.forEach((s, idx) => {
      for (const sec of s.run.sections) {
        for (const it of sec.items) {
          const keeper = newest.get(it.id);
          if (keeper === undefined || idx >= keeper) continue;
          for (const e of it.evidence) {
            if (!e.path || !e.path.startsWith("evidence/") || e.path.split("/").includes("..")) continue;
            rmSync(join(s.dir, e.path), { force: true });
          }
        }
      }
    });
  }

  list(): SavedRunInfo[] {
    if (!existsSync(this.runsDir())) return [];
    const out: SavedRunInfo[] = [];
    for (const name of readdirSync(this.runsDir())) {
      if (name.startsWith(".")) continue;
      const run = readSavedRun(join(this.runsDir(), name));
      if (!run) continue;
      const checked = new Set(
        // Not validated: one damaged saved run must not stop every command.
        run.sections.flatMap((sec) => sec?.items ?? []).flatMap((item) => item?.evidence ?? []).map((e) => e?.commit).filter((c) => typeof c === "string"),
      );
      out.push({
        name, branch: run.branch, commit: run.commit, created_at: run.created_at, title: run.title, release: run.since !== undefined,
        checked_at: [...checked],
      });
    }
    return out.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.name < b.name ? -1 : 1));
  }

  read(name: string): { run: Run; state: PageState; dir: string } | undefined {
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") return undefined;
    const dir = join(this.runsDir(), name);
    const run = readSavedRun(dir);
    if (!run) return undefined;
    const state = pageStateForRun(run, parsePageState(readJson(join(dir, "page-state.json"))) ?? {});
    return { run: withoutPersonTicks(run), state, dir };
  }

  private startFile(runName: string, suffix = ".json"): string {
    if (!runName || runName.includes("/") || runName.includes("\\") || runName.startsWith(".")) throw new Error(`Bad run name: ${runName}`);
    return join(this.dir, "starts", `${runName}${suffix}`);
  }

  writeStart(runName: string, start: ReleaseStart): void {
    const file = this.startFile(runName);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(start, null, 2) + "\n");
  }

  removeStart(runName: string): void {
    rmSync(this.startFile(runName), { force: true });
  }

  starts(): { name: string; start: ReleaseStart; written: number }[] {
    const dir = join(this.dir, "starts");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((file) => {
      const name = file.slice(0, -".json".length);
      const start = this.readStart(name);
      return start ? [{ name, start, written: statSync(join(dir, file)).mtimeMs }] : [];
    });
  }

  readStart(runName: string): ReleaseStart | undefined {
    let file: string;
    try {
      file = this.startFile(runName);
    } catch {
      return undefined;
    }
    const raw = readJson(file) as ReleaseStart | undefined;
    return raw && typeof raw === "object" && Array.isArray(raw.checks) ? raw : undefined;
  }

  writeMasterStart(runName: string, s: MasterStart): void {
    const file = this.startFile(runName, ".master.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
  }

  removeMasterStart(runName: string): void {
    rmSync(this.startFile(runName, ".master.json"), { force: true });
  }

  readMasterStart(runName: string): MasterStart | undefined {
    let file: string;
    try {
      file = this.startFile(runName, ".master.json");
    } catch {
      return undefined;
    }
    const raw = readJson(file) as MasterStart | undefined;
    return raw && typeof raw === "object" && Array.isArray(raw.items) ? raw : undefined;
  }
}
