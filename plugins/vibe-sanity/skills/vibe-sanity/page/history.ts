/**
 * The history store: snapshots of finished runs, kept outside the repo so a
 * later release run can start from the checks and results they hold.
 *
 *   <dataRoot>/repos/<repo id>/runs/<run folder name>/{run.json,page-state.json,evidence/}
 *   <dataRoot>/repos/<repo id>/starts/<release run folder name>.json
 *
 * Everything goes through `HistoryStore`, so a shared store can replace the
 * local one later.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parsePageState } from "./checklist.ts";
import type { PageState } from "./checklist.ts";
import { repoId } from "./git.ts";
import { runFolderName } from "./run.ts";
import type { Run } from "./run.ts";

export interface SavedRunInfo {
  name: string;
  branch: string;
  commit: string;
  created_at: string;
  title: string;
  release: boolean;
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

export interface HistoryStore {
  save(runDir: string): void;
  /** Oldest first by created_at. */
  list(): SavedRunInfo[];
  read(name: string): { run: Run; state: PageState; dir: string } | undefined;
  writeStart(runName: string, start: ReleaseStart): void;
  readStart(runName: string): ReleaseStart | undefined;
}

/** Where the store lives: $VIBE_SANITY_DATA, else $XDG_DATA_HOME/vibe-sanity, else ~/.local/share/vibe-sanity. */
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

/** The run with a `person` evidence entry on each item the person ticked done. Does not touch the original. */
function withPersonTicks(run: Run, state: PageState): Run {
  const copy = structuredClone(run);
  copy.sections.forEach((section, si) => {
    section.items.forEach((item, ii) => {
      const tick = state[`${si}.${ii}`];
      if (!tick || tick.done !== true || tick.seeded === true) return;
      if (item.evidence.some((e) => e.kind === "person")) return;
      item.evidence.push({
        kind: "person",
        origin: "person",
        summary: "Ticked done by a person",
        commit: run.commit,
        dirty: run.dirty,
      });
    });
  });
  return copy;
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
    const state = parsePageState(readJson(join(runDir, "page-state.json"))) ?? {};
    const name = runFolderName(run.branch, run.commit);
    const target = join(this.runsDir(), name);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "run.json"), JSON.stringify(withPersonTicks(run, state), null, 2) + "\n");
    writeFileSync(join(target, "page-state.json"), JSON.stringify(state, null, 2) + "\n");
    if (existsSync(join(runDir, "evidence"))) cpSync(join(runDir, "evidence"), join(target, "evidence"), { recursive: true });
    this.prune(name, run);
  }

  /** Deletes evidence files of older snapshots of the branch for checks this run now passes or covers. */
  private prune(newName: string, newRun: Run): void {
    const settled = new Set<string>();
    for (const s of newRun.sections) for (const it of s.items) if (it.status === "pass" || it.status === "covered") settled.add(it.id);
    if (settled.size === 0) return;
    for (const info of this.list()) {
      if (info.name === newName || info.branch !== newRun.branch || info.created_at >= newRun.created_at) continue;
      const dir = join(this.runsDir(), info.name);
      const old = readSavedRun(dir);
      if (!old) continue;
      for (const s of old.sections) {
        for (const it of s.items) {
          if (!settled.has(it.id)) continue;
          for (const e of it.evidence) {
            if (!e.path || !e.path.startsWith("evidence/") || e.path.split("/").includes("..")) continue;
            rmSync(join(dir, e.path), { force: true });
          }
        }
      }
    }
  }

  list(): SavedRunInfo[] {
    if (!existsSync(this.runsDir())) return [];
    const out: SavedRunInfo[] = [];
    for (const name of readdirSync(this.runsDir())) {
      const run = readSavedRun(join(this.runsDir(), name));
      if (!run) continue;
      out.push({ name, branch: run.branch, commit: run.commit, created_at: run.created_at, title: run.title, release: run.since !== undefined });
    }
    return out.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.name < b.name ? -1 : 1));
  }

  read(name: string): { run: Run; state: PageState; dir: string } | undefined {
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") return undefined;
    const dir = join(this.runsDir(), name);
    const run = readSavedRun(dir);
    if (!run) return undefined;
    const state = parsePageState(readJson(join(dir, "page-state.json"))) ?? {};
    return { run, state, dir };
  }

  private startFile(runName: string): string {
    if (!runName || runName.includes("/") || runName.includes("\\") || runName.startsWith(".")) throw new Error(`Bad run name: ${runName}`);
    return join(this.dir, "starts", `${runName}.json`);
  }

  writeStart(runName: string, start: ReleaseStart): void {
    const file = this.startFile(runName);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(start, null, 2) + "\n");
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
}
