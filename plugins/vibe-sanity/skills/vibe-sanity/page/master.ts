/**
 * The master checklist: a curated list of checks for a whole app, kept in one
 * JSON file. Results never go in it; they stay in the run folder.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { originUrl } from "./git.ts";
import { ID, SURFACES } from "./run.ts";
import type { Surface } from "./run.ts";

export const MASTER_FILE = "vibe-sanity.master.json";
const RISKS = ["high", "medium", "low"] as const;

export interface MasterRepo {
  name: string;
  remote?: string;
}
/** `from`: "bootstrap" | "manual" | a run folder name. `why`: the reason it joined the list. */
export interface MasterAdded {
  on: string;
  from: string;
  pr?: number;
  why?: string;
}
export interface MasterItem {
  id: string;
  text: string;
  steps?: string[];
  surface?: Surface;
  risk?: (typeof RISKS)[number];
  repo?: string;
  uses?: string[];
  paths?: string[];
  added: MasterAdded;
}
export interface MasterArea {
  heading: string;
  note?: string;
  items: MasterItem[];
}
export interface MasterFile {
  schema_version: 1;
  app: string;
  /** The team's own words at the top of the page, one string per paragraph. */
  intro?: string[];
  repos: MasterRepo[];
  areas: MasterArea[];
  not_covered?: string[];
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);

/** Every problem with a parsed master file, or `[]` when it is valid. */
export function validateMaster(raw: unknown): string[] {
  const out: string[] = [];
  if (!isObj(raw)) return ["the master file must be a JSON object"];
  if (raw.schema_version !== 1) out.push("schema_version must be 1");
  if (!isText(raw.app)) out.push("app must be a non-empty string");
  const repoNames = new Set<string>();
  if (!Array.isArray(raw.repos) || raw.repos.length === 0) out.push("repos must list at least one repo");
  else {
    raw.repos.forEach((r, i) => {
      if (!isObj(r) || !isText(r.name)) return void out.push(`repos[${i}]: name must be a non-empty string`);
      if (repoNames.has(r.name)) out.push(`repos[${i}]: duplicate repo name "${r.name}"`);
      repoNames.add(r.name);
      if (r.remote !== undefined && !isText(r.remote)) out.push(`repos[${i}]: remote must be a non-empty string`);
    });
  }
  if (raw.intro !== undefined && !isTextList(raw.intro)) out.push("intro must be a list of non-empty strings");
  if (raw.not_covered !== undefined && !isTextList(raw.not_covered)) out.push("not_covered must be a list of non-empty strings");
  if (!Array.isArray(raw.areas)) {
    out.push("areas must be a list");
    return out;
  }
  const seen = new Set<string>();
  raw.areas.forEach((a, ai) => {
    if (!isObj(a)) return void out.push(`areas[${ai}]: must be an object`);
    if (!isText(a.heading)) out.push(`areas[${ai}]: heading must be a non-empty string`);
    if (a.note !== undefined && typeof a.note !== "string") out.push(`areas[${ai}]: note must be a string`);
    if (!Array.isArray(a.items)) return void out.push(`areas[${ai}]: items must be a list`);
    a.items.forEach((it: unknown, ii: number) => {
      if (!isObj(it)) return void out.push(`areas[${ai}].items[${ii}]: must be an object`);
      const id = typeof it.id === "string" ? it.id : `areas[${ai}].items[${ii}]`;
      const p = (msg: string) => out.push(`item ${id}: ${msg}`);
      if (typeof it.id !== "string" || !ID.test(it.id)) p("id must be lowercase letters, digits and dashes, starting with a letter or digit");
      else if (seen.has(it.id)) p("duplicate id");
      else seen.add(it.id);
      if (!isText(it.text)) p("text must be a non-empty string");
      if (it.steps !== undefined && !isTextList(it.steps)) p("steps must be a list of non-empty strings");
      if (it.paths !== undefined && !isTextList(it.paths)) p("paths must be a list of non-empty strings");
      if (it.surface !== undefined && !SURFACES.includes(it.surface as Surface)) p(`surface must be one of ${SURFACES.join(", ")}`);
      if (it.risk !== undefined && !RISKS.includes(it.risk as (typeof RISKS)[number])) p(`risk must be one of ${RISKS.join(", ")}`);
      for (const k of ["status", "evidence"]) if (k in it) p(`${k} never goes in the master file; results stay in the run folder`);
      if (it.repo !== undefined) {
        if (!isText(it.repo) || !repoNames.has(it.repo)) p(`repo "${String(it.repo)}" is not in repos`);
      } else if (repoNames.size > 1) p("repo is required when repos lists more than one repo");
      if (it.uses !== undefined) {
        if (!isTextList(it.uses)) p("uses must be a list of repo names");
        else for (const u of it.uses) if (!repoNames.has(u)) p(`uses names "${u}", which is not in repos`);
      }
      const ad = it.added;
      if (!isObj(ad) || !isText(ad.on) || !isText(ad.from)) p("added must be { on, from }");
      else if (ad.pr !== undefined && !(Number.isInteger(ad.pr) && (ad.pr as number) > 0)) p("added.pr must be a positive integer");
      if (isObj(ad) && ad.why !== undefined && !isText(ad.why)) p("added.why must be text");
    });
  });
  return out;
}

export function readMaster(path: string): MasterFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`cannot read the master file ${path}: ${(e as Error).message}`);
  }
  const problems = validateMaster(raw);
  if (problems.length > 0) throw new Error(`the master file ${path} has problems:\n- ${problems.join("\n- ")}`);
  return raw as MasterFile;
}

function ordered(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

export function writeMaster(path: string, m: MasterFile): void {
  const doc = {
    ...ordered(m as unknown as Record<string, unknown>, ["schema_version", "app", "intro"]),
    repos: m.repos.map((r) => ordered({ ...r }, ["name", "remote"])),
    areas: m.areas.map((a) => ({
      ...ordered({ ...a }, ["heading", "note"]),
      items: a.items.map((it) => ({
        ...ordered({ ...it }, ["id", "text", "steps", "surface", "risk", "repo", "uses", "paths"]),
        added: ordered({ ...it.added }, ["on", "from", "pr", "why"]),
      })),
    })),
    ...ordered(m as unknown as Record<string, unknown>, ["not_covered"]),
  };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, path);
}

export function masterItems(m: MasterFile): { area: string; item: MasterItem }[] {
  return m.areas.flatMap((a) => a.items.map((item) => ({ area: a.heading, item })));
}

/** A git remote as `host/owner/name`: no scheme, credentials, `.git` or trailing slash; host lowercased. */
export function normalizeRemote(url: string): string {
  let s = url.trim();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const slash = s.indexOf("/");
  const colon = s.indexOf(":");
  // scp-like "git@host:owner/name": the first colon comes before any slash.
  const scp = colon !== -1 && (slash === -1 || colon < slash) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim());
  if (scp) s = `${s.slice(0, colon)}/${s.slice(colon + 1)}`;
  s = s.slice(s.lastIndexOf("@", s.indexOf("/") === -1 ? s.length : s.indexOf("/")) + 1);
  s = s.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const i = s.indexOf("/");
  const host = (i === -1 ? s : s.slice(0, i)).replace(/:\d+$/, "").toLowerCase();
  return i === -1 ? host : `${host}${s.slice(i)}`;
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VIBE_SANITY_CONFIG) return env.VIBE_SANITY_CONFIG;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "vibe-sanity");
  return join(env.HOME || homedir(), ".config", "vibe-sanity");
}

/** Machine-local links, keyed by normalized remote: where the master file and this app's checkouts are. */
export interface LinkFile {
  masters: Record<string, string>;
  checkouts: Record<string, string>;
}

function strMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObj(v)) for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return out;
}

export function readLinks(env: NodeJS.ProcessEnv = process.env): LinkFile {
  const file = join(configDir(env), "masters.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { masters: {}, checkouts: {} };
    throw new Error(`cannot read the link file ${file}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`the link file ${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObj(raw) || (raw.masters !== undefined && !isObj(raw.masters)) || (raw.checkouts !== undefined && !isObj(raw.checkouts)))
    throw new Error(`the link file ${file} must be an object with "masters" and "checkouts" objects`);
  return { masters: strMap(raw.masters), checkouts: strMap(raw.checkouts) };
}

export function writeLinks(l: LinkFile, env: NodeJS.ProcessEnv = process.env): void {
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true });
  const sorted = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)));
  const file = join(dir, "masters.json");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ masters: sorted(l.masters), checkouts: sorted(l.checkouts) }, null, 2)}\n`);
  renameSync(tmp, file);
}

/** `--master` path, else the file at the repo root, else the local link for the repo's origin, else null. */
export function findMaster(root: string, opts: { flag?: string; env?: NodeJS.ProcessEnv }): string | null {
  if (opts.flag) return resolve(opts.flag);
  const atRoot = join(root, MASTER_FILE);
  if (existsSync(atRoot)) return atRoot;
  const url = originUrl(root);
  if (!url) return null;
  return readLinks(opts.env).masters[normalizeRemote(url)] ?? null;
}

/** Which `repos` entry this checkout is: by remote, or the only entry when it has none. */
export function repoNameFor(m: MasterFile, root: string): string | null {
  const url = originUrl(root);
  if (url) {
    const n = normalizeRemote(url);
    const hit = m.repos.find((r) => r.remote && normalizeRemote(r.remote) === n);
    if (hit) return hit.name;
  }
  if (m.repos.length === 1 && !m.repos[0].remote) return m.repos[0].name;
  return null;
}
