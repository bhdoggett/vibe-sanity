/**
 * The run file: one verification run of one change, and the single source of
 * truth for the page, the report and anything that reads runs later.
 *
 * A run lives in its own folder, `.vibe-sanity/runs/<branch>-<sha>/`:
 *
 *   run.json         this schema (schema_version 1)
 *   evidence/        recordings, screenshots, command logs
 *   page-state.json  the person's ticks and notes by item id, written by `serve`
 *   report.md        written by `report`
 *
 * An agent with a shell can edit run.json directly, so the rules here are
 * enforced by `validateRun`, which `serve`, `report` and `share` run on the
 * whole file every time. The skill's text explains the rules; this enforces them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type AgentResult, type Checklist, coverKey, type Item, type PageState } from "./checklist.ts";
import { redact } from "./redact.ts";

export const SCHEMA_VERSION = 1;

/** after_release: can only be checked once the release is public; outside the go/no-go. */
export const STATUSES = ["pass", "fail", "covered", "blocked", "needs_human", "skip", "after_release"] as const;
export type Status = (typeof STATUSES)[number];

/** Where an item came from. */
export const ITEM_ORIGINS = ["review", "found-in-review", "found-while-verifying", "master"] as const;
export type ItemOrigin = (typeof ITEM_ORIGINS)[number];

export const EVIDENCE_KINDS = ["http", "recording", "screenshot", "command", "log", "code", "test"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Who produced a piece of evidence. A person's tick is not evidence here: it stays in page-state.json. */
export const EVIDENCE_ORIGINS = ["reviewer", "verifier", "runner", "implementer"] as const;
export type EvidenceOrigin = (typeof EVIDENCE_ORIGINS)[number];

export const SURFACES = ["ui", "api", "cli", "other"] as const;
export type Surface = (typeof SURFACES)[number];

export interface Evidence {
  kind: EvidenceKind;
  origin: EvidenceOrigin;
  /** One line: what this shows. */
  summary: string;
  /** Inline evidence: an HTTP exchange, a code excerpt, test names. Redacted. */
  text?: string;
  /** A file inside the run folder, relative to it. */
  path?: string;
  /** sha256 of that file, hex. */
  sha256?: string;
  /** The commit the evidence was taken on. */
  commit: string;
  /** Whether the working tree had uncommitted changes then. */
  dirty?: boolean;
  /** For `command` evidence: the command line and its exit code. */
  command?: string;
  exit_code?: number;
}

export interface RunItem {
  /** Stable id: lowercase letters, digits and dashes. */
  id: string;
  /** What to do and what you should see. Inline markdown. */
  text: string;
  /** Steps under the item, shown as numbered lines; following them all ticks the item. */
  steps?: string[];
  origin: ItemOrigin;
  risk?: "high" | "medium" | "low";
  /** ui items need a recording to pass. */
  surface?: Surface;
  /** Unset until the verifier runs it. */
  status?: Status;
  note?: string;
  evidence: Evidence[];
  /** Git pathspecs this check depends on; used to decide whether a later run can carry it. */
  paths?: string[];
  /** Set when the check was carried over from an earlier run instead of run again. */
  carried?: Carried;
  /** For a master item: the repo (name in `master.repos`) whose checkout it runs against. */
  repo?: string;
  /** For a master item: the other repos (names in `master.repos`) the check also runs through. */
  uses?: string[];
  /** A check worth adding to the master file, for the person to approve. */
  master_candidate?: { area: string; reason: string };
}

/** What a master run knows of one repo's checkout. Empty means unknown. */
export interface MasterRepoState {
  dir?: string;
  commit?: string;
  dirty?: boolean;
}

/** Where a carried check was last checked. */
export interface Carried {
  run: string;
  branch: string;
  pr?: number;
  commit: string;
}

/** A check from the earlier run that no longer applies. */
export interface Retired {
  id: string;
  text: string;
  reason: string;
  merged_into?: string;
  /** Kept so a merged PR's check can be collected back. */
  steps?: string[];
  surface?: Surface;
  risk?: "high" | "medium" | "low";
  paths?: string[];
}

export interface RunSection {
  heading: string;
  note?: string;
  items: RunItem[];
}

export interface Run {
  schema_version: 1;
  title: string;
  intro?: string;
  branch: string;
  /** HEAD when the run started. */
  commit: string;
  /** Whether the tree had uncommitted changes when the run started. */
  dirty: boolean;
  created_at: string;
  /** The implementer's note: how to start the app, accounts, data, flags. */
  how_to_run?: string;
  roles: {
    /** True when reviewer and verifier ran as separate agents with their own context. */
    separate: boolean;
    reviewer?: string;
    verifier?: string;
  };
  /** Verify, fix, recheck rounds so far. */
  rounds?: number;
  sections: RunSection[];
  /** Checks the reviewer ranked below the cut, one line each. Required, may be empty. */
  not_covered: string[];
  /** For a release run: the git ref it started from. */
  since?: string;
  /** Checks from the earlier run that were dropped, with the reason. */
  retired?: Retired[];
  /** For a run that joined a master checklist. `repo` is this run's own repo's name in `repos`. */
  master?: { path: string; sha256: string; app: string; ids: string[]; repo: string; repos: Record<string, MasterRepoState> };
  /** The master file this run points at, without having joined its items. */
  master_ref?: { path: string };
  /** Ids of master candidates already written to the master file. */
  promoted?: string[];
}

export interface ValidateOptions {
  /** The run folder: evidence paths resolve and must stay inside it. */
  dir: string;
  /** Check that evidence files exist and match their sha256. Default true. */
  files?: boolean;
}

export const ID = /^[a-z0-9][a-z0-9-]*$/;
const SHA = /^[0-9a-f]{7,40}$/;
const RECORDING_EXT = [".gif", ".mp4", ".webm"];
const SCREENSHOT_EXT = [".png", ".jpg", ".jpeg", ".webp"];

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** A path inside the run folder, or null. Symlinks that leave the folder count as outside. */
export function insideRun(dir: string, path: string): string | null {
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) return null;
  const full = resolve(dir, path);
  if (!existsSync(full)) return full;
  const root = realpathSync(dir);
  const real = realpathSync(full);
  return real === root || real.startsWith(root + sep) ? full : null;
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * Every problem with a run, as readable lines; empty means valid.
 * Problems name the item id, so an agent can find and fix each one.
 */
export function validateRun(raw: unknown, opts: ValidateOptions): string[] {
  const problems: string[] = [];
  const p = (where: string, what: string) => problems.push(`${where}: ${what}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["run.json: not a JSON object"];
  const run = raw as Record<string, unknown>;

  if (run.schema_version !== SCHEMA_VERSION) p("run", `schema_version must be ${SCHEMA_VERSION}`);
  if (!isText(run.title)) p("run", "title is required");
  if (typeof run.branch !== "string") p("run", "branch is required");
  if (typeof run.commit !== "string" || !SHA.test(run.commit)) p("run", "commit must be a git sha");
  if (typeof run.dirty !== "boolean") p("run", "dirty must be true or false");
  const roles = run.roles as Record<string, unknown> | undefined;
  if (!roles || typeof roles.separate !== "boolean") p("run", "roles.separate must be true or false");
  if (!Array.isArray(run.not_covered)) {
    p("run", `not_covered is required: the reviewer's lower-risk checks, one line each ([] if there are none)`);
  } else if (run.not_covered.some((x) => !isText(x))) {
    p("run", "not_covered entries must be non-empty text");
  }
  if (run.since !== undefined && !isText(run.since)) p("run", "since must be the git ref the release run started from");
  // The fields a retired entry keeps from its item, checked the same way for both.
  const checkItemFields = (it: any, at: string) => {
    if (it.steps !== undefined && (!Array.isArray(it.steps) || it.steps.some((x: unknown) => !isText(x)))) {
      p(at, "steps must be a list of text");
    }
    if (it.risk !== undefined && !["high", "medium", "low"].includes(it.risk)) p(at, "risk must be high, medium or low");
    if (it.surface !== undefined && !SURFACES.includes(it.surface)) p(at, `surface must be one of ${SURFACES.join(", ")}`);
    if (it.paths !== undefined && (!Array.isArray(it.paths) || it.paths.some((x: unknown) => !isText(x)))) {
      p(at, "paths must be a list of git pathspecs (non-empty text)");
    }
  };
  const textList = (v: unknown) => Array.isArray(v) && v.every((x) => isText(x));
  if (
    run.retired !== undefined &&
    (!Array.isArray(run.retired) ||
      run.retired.some((r: any) => !r || typeof r !== "object" || !isText(r.id) || !isText(r.text) || !isText(r.reason) ||
        (r.merged_into !== undefined && !isText(r.merged_into))))
  ) {
    p("run", "retired entries need id, text and reason");
  }
  for (const r of Array.isArray(run.retired) ? (run.retired as any[]) : []) {
    if (r && typeof r === "object") checkItemFields(r, `retired ${r.id}`);
  }
  const m = run.master as any;
  if (m !== undefined) {
    const okRepos = m && typeof m.repos === "object" && m.repos !== null && !Array.isArray(m.repos) &&
      Object.values(m.repos).every((v: any) => v && typeof v === "object" && !Array.isArray(v) &&
        (v.dir === undefined || typeof v.dir === "string") && (v.commit === undefined || typeof v.commit === "string") &&
        (v.dirty === undefined || typeof v.dirty === "boolean"));
    if (!m || typeof m !== "object" || !isText(m.path) || !isText(m.sha256) || !isText(m.app) || !textList(m.ids) || !isText(m.repo) || !okRepos) {
      p("run", "master needs path, sha256, app, ids, repo and repos");
    }
  }
  const mr = run.master_ref as any;
  if (mr !== undefined && (!mr || typeof mr !== "object" || !isText(mr.path))) p("run", "master_ref needs a path");
  if (run.promoted !== undefined && !textList(run.promoted)) p("run", "promoted must be a list of item ids");
  if (!Array.isArray(run.sections)) {
    p("run", "sections must be an array");
    return problems;
  }

  // Only a release run may carry a check.
  const release = isText(run.since);
  const ids = new Set<string>();
  let count = 0;
  run.sections.forEach((s: any, si: number) => {
    const where = `section ${si + 1}`;
    if (!s || typeof s !== "object") return p(where, "not an object");
    if (!isText(s.heading)) p(where, "heading is required");
    if (!Array.isArray(s.items)) return p(where, "items must be an array");
    s.items.forEach((it: any, ii: number) => {
      // Master items come from the master file, not the reviewer.
      if (it?.origin !== "master") count++;
      const at = isText(it?.id) ? `item ${it.id}` : `${where} item ${ii + 1}`;
      if (!it || typeof it !== "object") return p(at, "not an object");
      if (!isText(it.id) || !ID.test(it.id)) p(at, "id must be lowercase letters, digits and dashes");
      else if (ids.has(it.id)) p(at, "id is used twice");
      else ids.add(it.id);
      if (!isText(it.text)) p(at, "text is required");
      checkItemFields(it, at);
      if (!ITEM_ORIGINS.includes(it.origin)) p(at, `origin must be one of ${ITEM_ORIGINS.join(", ")}`);
      if (it.status !== undefined && !STATUSES.includes(it.status)) p(at, `status must be one of ${STATUSES.join(", ")}`);
      if (it.note !== undefined && typeof it.note !== "string") p(at, "note must be text");
      if (it.repo !== undefined && !isText(it.repo)) p(at, "repo must be text");
      if (it.uses !== undefined && !textList(it.uses)) p(at, "uses must be a list of repo names");
      const mc = it.master_candidate;
      if (mc !== undefined && (!mc || typeof mc !== "object" || !isText(mc.area) || !isText(mc.reason))) {
        p(at, "master_candidate needs area and reason");
      }
      if (mc !== undefined && it.origin === "master") {
        p(at, "master_candidate is only for the run's own items; a master item is in the master file already");
      }
      const c = it.carried;
      if (c !== undefined) {
        const okPr = c?.pr === undefined || (Number.isInteger(c.pr) && c.pr > 0);
        if (!c || typeof c !== "object" || !isText(c.run) || !isText(c.branch) || typeof c.commit !== "string" || !SHA.test(c.commit) || !okPr) {
          p(at, "carried needs run, branch and the commit as a git sha");
        }
        if (it.origin === "master") p(at, "a master item is never carried; it always runs fresh in this run");
        else if (!release) p(at, "carried is only valid in a release run (one started with `init --since`)");
      }
      if (!Array.isArray(it.evidence)) return p(at, "evidence must be an array ([] when there is none)");

      const kinds = new Set<string>();
      it.evidence.forEach((e: any, ei: number) => {
        const ew = `${at} evidence ${ei + 1}`;
        if (!e || typeof e !== "object") return p(ew, "not an object");
        if (!EVIDENCE_KINDS.includes(e.kind)) return p(ew, `kind must be one of ${EVIDENCE_KINDS.join(", ")}`);
        kinds.add(e.kind);
        if (!EVIDENCE_ORIGINS.includes(e.origin)) p(ew, `origin must be one of ${EVIDENCE_ORIGINS.join(", ")}`);
        if (!isText(e.summary)) p(ew, "summary is required");
        if (typeof e.commit !== "string" || !SHA.test(e.commit)) p(ew, "commit must be the git sha it was taken on");
        if (e.text !== undefined && typeof e.text !== "string") p(ew, "text must be text");
        if (typeof e.text === "string" && redact(e.text) !== e.text) p(ew, "text holds what looks like a secret; redact it");
        const fileKind = e.kind === "recording" || e.kind === "screenshot";
        if (fileKind && !isText(e.path)) p(ew, `${e.kind} evidence needs a path`);
        if (!fileKind && !isText(e.path) && !isText(e.text)) p(ew, "needs text or a path");
        if (e.kind === "command" && (!isText(e.command) || typeof e.exit_code !== "number")) {
          p(ew, "command evidence needs command and exit_code; use `cli.ts run -- <command>`");
        }
        if (isText(e.path)) {
          const ext = extname(e.path).toLowerCase();
          if (e.kind === "recording" && !RECORDING_EXT.includes(ext)) p(ew, `a recording must be ${RECORDING_EXT.join(", ")}`);
          if (e.kind === "screenshot" && !SCREENSHOT_EXT.includes(ext)) p(ew, `a screenshot must be ${SCREENSHOT_EXT.join(", ")}`);
          const full = insideRun(opts.dir, e.path);
          if (!full) return p(ew, `path ${e.path} must be inside the run folder; use \`cli.ts attach\``);
          if (!/^[0-9a-f]{64}$/.test(e.sha256 ?? "")) return p(ew, "sha256 of the file is required");
          if (opts.files !== false) {
            if (!existsSync(full)) p(ew, `file ${e.path} is missing`);
            else if (sha256File(full) !== e.sha256) p(ew, `file ${e.path} changed after it was recorded (sha256 differs)`);
          }
        }
      });

      const has = (k: EvidenceKind) => kinds.has(k);
      const nEvidence = it.evidence.length;
      switch (it.status) {
        case "pass":
          if (!nEvidence) p(at, "pass needs evidence");
          else if (it.surface === "ui" && !has("recording")) p(at, "a ui pass needs a recording; without one it is at most covered");
          else if ([...kinds].every((k) => k === "code")) p(at, "pass needs evidence from running it, not only from reading code");
          break;
        case "fail":
          if (!nEvidence) p(at, "fail needs evidence");
          break;
        case "covered":
          if (!has("test") && !has("command")) p(at, "covered needs test evidence naming the tests");
          break;
        case "blocked":
        case "needs_human":
        case "skip":
        case "after_release":
          if (!isText(it.note)) p(at, `${it.status} needs a note saying why`);
          break;
      }
    });
  });
  if (Array.isArray(run.retired)) count += run.retired.length;
  if (count === 0) p("run", "no items: the reviewer has not written the checklist yet");
  return problems;
}

/** Reads and validates a run folder; throws with every problem listed. */
export function loadRun(dir: string, opts: { files?: boolean } = {}): Run {
  const file = join(dir, "run.json");
  if (!existsSync(file)) throw new Error(`No run.json in ${dir}; start one with \`cli.ts init\``);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const problems = validateRun(raw, { dir, files: opts.files });
  if (problems.length) {
    throw new Error(`${file} is not valid (${problems.length} problem${problems.length > 1 ? "s" : ""}):\n  - ${problems.join("\n  - ")}`);
  }
  return raw as Run;
}

export function allRunItems(run: Run): RunItem[] {
  return run.sections.flatMap((s) => s.items);
}

const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

export interface CommitMark {
  /** The newest-looking commit the item's evidence was taken on, when not HEAD. */
  olderCommit?: string;
  /** Some of its evidence was taken with uncommitted changes. */
  dirty: boolean;
}

/** Marks for evidence taken on another commit than `head`, or on a dirty tree. */
export function commitMark(item: RunItem, head: string): CommitMark {
  const older = item.evidence.find((e) => !sameCommit(e.commit, head));
  return {
    ...(older ? { olderCommit: older.commit.slice(0, 7) } : {}),
    dirty: item.evidence.some((e) => e.dirty),
  };
}

const ORIGIN_LABEL: Record<ItemOrigin, string> = {
  review: "",
  "found-in-review": "Found in review",
  "found-while-verifying": "Found while verifying",
  master: "Master",
};

/** Where a carried check came from, for people: "PR #7", or the branch without a PR. */
function carriedFrom(c: Carried): string {
  return c.pr ? `PR #${c.pr}` : c.branch;
}

/** The details above the page's title: repo, PR or branch, commit, date, the release's start, and the round when there were several. */
function runMeta(run: Run, repo?: string, pr?: number): string[] {
  return [
    ...(repo ? [repo] : []),
    pr ? `PR ${pr}` : `branch ${run.branch}`,
    `${run.commit.slice(0, 7)}${run.dirty ? " + uncommitted changes" : ""}`,
    ...(run.created_at ? [run.created_at.slice(0, 10)] : []),
    ...(run.since ? [`since ${run.since}`] : []),
    ...(run.rounds && run.rounds > 1 ? [`round ${run.rounds}`] : []),
  ];
}

const POSITIONAL = /^\d+(\.\d+)*$/;
/** Page state keys of the promotion group's ticks: `promote:<item id>`. */
const PROMOTE = "promote:";
/** Page state keys that name no item: promotion ticks, and marks on Not covered entries (`coverKey`). */
const apart = (key: string): boolean => key.startsWith(PROMOTE) || key.startsWith("cover:");

/** A Not covered entry the person asked to have covered. */
export interface CoverRequest {
  text: string;
  /** Redacted, on one line. */
  note?: string;
}

/** The entries marked to be covered. A mark whose entry is gone or reworded is ignored. */
export function coverRequests(run: Run, state: PageState): CoverRequest[] {
  return run.not_covered.flatMap((text) => {
    const mark = state[coverKey(text)];
    if (!mark?.done) return [];
    // Redacted first: some secrets are only recognised at the start of a line.
    const note = redact(mark.note ?? "").replace(/\s+/g, " ").trim();
    return [{ text, ...(note ? { note } : {}) }];
  });
}

/**
 * A run's page state keyed by item id. Before 1.2 the page keyed it by
 * position ("<section>.<item>"); such a state is mapped through the run's
 * current sections, and keys that name no item are dropped. A state is only
 * read as positional when every key looks positional and none is an item id
 * (ids may be digits). Anything else is returned as it is.
 */
export function pageStateForRun(run: Run, state: PageState): PageState {
  // These name no position: they neither decide how the rest is read nor get mapped.
  const keys = Object.keys(state).filter((k) => !apart(k));
  const ids = new Set(allRunItems(run).map((i) => i.id));
  if (!keys.length || !keys.every((k) => POSITIONAL.test(k)) || keys.some((k) => ids.has(k))) return state;
  const out: PageState = Object.fromEntries(Object.entries(state).filter(([k]) => apart(k)));
  for (const k of keys) {
    const [si, ii, ...rest] = k.split(".").map(Number);
    const id = rest.length ? undefined : run.sections[si]?.items[ii]?.id;
    if (id !== undefined) out[id] = state[k];
  }
  return out;
}

/**
 * The page's storage key for a run: its folder and when the run began, so a
 * run folder made again at the same path never gets the old run's browser copy.
 */
export function runKey(dir: string, run: Pick<Run, "created_at">): string {
  return `${resolve(dir)}#${run.created_at}`;
}

/** The run as the page's checklist, with each item's status as its agent result. */
export function runToChecklist(run: Run, dir: string, head: string, opts: { repo?: string; pr?: number } = {}): Checklist {
  return {
    title: run.title,
    key: runKey(dir, run),
    home: resolve(dir),
    meta: runMeta(run, opts.repo, opts.pr),
    ...(opts.repo ? { repo: opts.repo } : {}),
    intro: [
      ...(run.intro ? [run.intro] : []),
      ...(run.roles.separate ? [] : ["Roles run in one context: the reviewer was not independent of the implementer."]),
    ],
    notCovered: run.not_covered,
    coverable: true,
    ...promoteList(run),
    ...(run.retired?.length ? { retired: run.retired.map((r) => ({ text: r.text, reason: r.reason })) } : {}),
    sections: run.sections.map((s) => ({
      heading: s.heading,
      notes: s.note ? [s.note] : [],
      items: s.items.map((it): Item => {
        const label = ORIGIN_LABEL[it.origin];
        const mark = commitMark(it, head);
        const marks = [
          mark.olderCommit ? `checked on ${mark.olderCommit}` : "",
          mark.dirty ? "uncommitted changes" : "",
        ].filter(Boolean);
        const recordings = it.evidence.filter((e) => e.kind === "recording" && e.path);
        const gif = recordings.find((e) => e.path!.endsWith(".gif"));
        const video = recordings.find((e) => !e.path!.endsWith(".gif"));
        const agent: AgentResult | undefined = it.status || it.carried
          ? {
            status: it.status ?? "needs_human",
            note: [it.note ?? "", marks.length ? `(${marks.join(", ")})` : ""].filter(Boolean).join(" "),
            evidence: it.evidence.length ? evidenceText(it) : undefined,
            gif: gif ? join(dir, gif.path!) : undefined,
            video: video ? join(dir, video.path!) : undefined,
            ...(it.carried ? { carried: `Carried over from ${carriedFrom(it.carried)}` } : {}),
            ...(it.carried && it.status === "pass" ? { startDone: true } : {}),
          }
          : undefined;
        return {
          id: it.id,
          text: label ? `**${label}:** ${it.text}` : it.text,
          children: [],
          ...(it.steps?.length ? { steps: it.steps } : {}),
          ...(agent ? { agent } : {}),
        };
      }),
    })),
  };
}

/** The candidates still to promote; none in a run that points at no master file. */
function promoteList(run: Run): Pick<Checklist, "promote"> {
  if (!run.master && !run.master_ref) return {};
  const promote = allRunItems(run).flatMap((it) =>
    it.master_candidate && !run.promoted?.includes(it.id)
      ? [{ id: it.id, text: it.text, area: it.master_candidate.area, reason: it.master_candidate.reason }]
      : []
  );
  return promote.length ? { promote } : {};
}

function evidenceText(it: RunItem): string {
  return it.evidence.map((e) => {
    const head = `[${e.kind}, ${e.origin}, ${e.commit.slice(0, 7)}${e.dirty ? "+dirty" : ""}] ${e.summary}`;
    const cmd = e.command ? `\n$ ${e.command}  (exit ${e.exit_code})` : "";
    const file = e.path ? `\nfile: ${e.path}` : "";
    return `${head}${cmd}${file}${e.text ? `\n${e.text}` : ""}`;
  }).join("\n\n");
}

// ---------- the report ----------

export type Bucket = "failed" | "needs_person" | "passed" | "carried" | "skipped" | "after_release";

export interface ReportItem {
  item: RunItem;
  section: string;
  bucket: Bucket;
  /** What decided the bucket, e.g. "verifier: pass", "person: problem". */
  decidedBy: string;
  personNote?: string;
  mark: CommitMark;
}

export interface Report {
  run: Run;
  /** The repo's name, when known; the report says where the run was. */
  repo?: string;
  head: string;
  headDirty: boolean;
  /** A master run whose starting set is gone, so its check was weaker. */
  startMissing?: boolean;
  /** The master file as the report may name it: never an absolute path. */
  masterFile?: string;
  items: ReportItem[];
  /** Not covered entries the person asked for: no checks yet, so in no count. */
  requested: CoverRequest[];
  /** `carried` and `after_release` are only present when there are some, so other reports are unchanged. */
  counts: Record<Exclude<Bucket, "carried" | "after_release">, number> & {
    carried?: number;
    after_release?: number;
    not_covered: number;
    total: number;
    person_checked: number;
  };
}

/**
 * Where each item lands. A person's mark on the page wins: their tick is
 * evidence that it works, their problem that it doesn't. Otherwise the
 * verifier's status decides, and anything not proven by running it
 * (covered, blocked, needs_human, never run) needs a person. An after-release
 * check waits in its own bucket, outside the go/no-go. A master item whose
 * repos are `blocked` (unknown, dirty or moved) is never passed.
 */
export function buildReport(
  run: Run,
  state: PageState,
  head: string,
  headDirty: boolean,
  opts: { repo?: string; root?: string; blocked?: (item: RunItem, tick?: { commit?: string }) => string[]; startMissing?: boolean } = {},
): Report {
  const items: ReportItem[] = [];
  const byId = pageStateForRun(run, state);
  let heldTicks = 0;
  for (const s of run.sections) {
    for (const item of s.items) {
      // The page stores each item under its id.
      const saved = byId[item.id];
      // A mark the page filled in from the verifier's status is not the person's.
      const person = saved && !saved.seeded ? saved : undefined;
      let bucket: Bucket;
      let decidedBy: string;
      if (person?.problem) [bucket, decidedBy] = ["failed", "person: problem"];
      else if (person?.done) [bucket, decidedBy] = ["passed", "person: checked"];
      else if (person?.skipped) [bucket, decidedBy] = ["skipped", "person: skipped"];
      else {
        const st = item.status;
        bucket = st === "pass" ? (item.carried ? "carried" : "passed")
          : st === "fail" ? "failed" : st === "skip" ? "skipped" : st === "after_release" ? "after_release" : "needs_person";
        decidedBy = st ? `verifier: ${st}` : "not run";
      }
      const tick = person?.done ? { ...(person.commit ? { commit: person.commit } : {}) } : undefined;
      const held = bucket === "passed" ? opts.blocked?.(item, tick) ?? [] : [];
      if (held.length) {
        bucket = "needs_person";
        if (person?.done) heldTicks++;
        decidedBy = `${person?.done ? "person: checked" : decidedBy}, but ${held.map((h) => `repo ${h}`).join(", ")}`;
      }
      items.push({
        item,
        section: s.heading,
        bucket,
        decidedBy,
        ...(saved?.note?.trim() ? { personNote: saved.note.trim() } : {}),
        mark: commitMark(item, head),
      });
    }
  }
  const count = (b: Bucket) => items.filter((i) => i.bucket === b).length;
  return {
    run,
    ...(opts.repo ? { repo: opts.repo } : {}),
    head,
    headDirty,
    ...(opts.startMissing ? { startMissing: true } : {}),
    ...(run.master ? { masterFile: shownPath(run.master.path, opts.root) } : {}),
    items,
    requested: coverRequests(run, byId),
    counts: {
      failed: count("failed"),
      needs_person: count("needs_person"),
      passed: count("passed"),
      skipped: count("skipped"),
      ...(count("carried") ? { carried: count("carried") } : {}),
      ...(count("after_release") ? { after_release: count("after_release") } : {}),
      not_covered: run.not_covered.length,
      total: items.length,
      // A tick held back by a blocked repo decided nothing.
      person_checked: items.filter((i) => i.decidedBy.startsWith("person")).length - heldTicks,
    },
  };
}

const STATUS_LABEL: Record<Status, string> = {
  pass: "pass",
  fail: "fail",
  covered: "covered by automated tests only",
  blocked: "blocked",
  needs_human: "needs a person",
  skip: "skipped",
  after_release: "after release",
};

/** Where a reader can open an evidence file, when it has been uploaded. */
export type EvidenceLink = (path: string) => string | undefined;

function reportLine(r: ReportItem, link: EvidenceLink): string {
  const it = r.item;
  const label = ORIGIN_LABEL[it.origin];
  const marks = [
    r.mark.olderCommit ? `checked on ${r.mark.olderCommit}` : "",
    r.mark.dirty ? "uncommitted changes" : "",
  ].filter(Boolean);
  let status = it.status ? STATUS_LABEL[it.status] : "not run";
  if (it.carried) {
    status = it.status === "pass"
      ? `passed on \`${it.carried.commit.slice(0, 7)}\` (${carriedFrom(it.carried)})`
      : `${status}; carried over from ${carriedFrom(it.carried)}`;
  }
  const decided = r.decidedBy.startsWith("person") ? `${r.decidedBy}; verifier: ${status}` : status;
  const kinds = [...new Set(it.evidence.map((e) => e.kind))];
  const parts = [
    `- ${label ? `**${label}:** ` : ""}${it.text}`,
    `  _${decided}${
      kinds.length ? `; evidence: ${kinds.join(", ")}` : ""
    }${marks.length ? `; ${marks.join(", ")}` : ""}_`,
  ];
  if (it.note?.trim()) parts.push(`  ${redact(it.note.trim()).replace(/\n+/g, " ")}`);
  const files = it.evidence.filter((e) => e.path && link(e.path)).map((e) => `[${e.kind}: ${e.summary}](${link(e.path!)})`);
  if (files.length) parts.push(`  ${files.join(" · ")}`);
  if (r.personNote) parts.push(`  > Person: ${redact(r.personNote).replace(/\n+/g, " ")}`);
  return parts.join("\n");
}

/** A path for a report others read: relative inside the repo at `root`, else the file name only. */
function shownPath(path: string, root?: string): string {
  const rel = root ? relative(root, path) : "";
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : basename(path);
}

/** The master checklist's own count, its file and the commits it ran against; nothing without one. */
function masterLines(rep: Report): string[] {
  const m = rep.run.master;
  if (!m) return [];
  const rows = rep.items.filter((i) => i.item.origin === "master");
  const count = (b: Bucket) => rows.filter((i) => i.bucket === b).length;
  const repos = Object.entries(m.repos).map(([name, r]) =>
    r.commit ? `${name} \`${r.commit.slice(0, 7)}\`${r.dirty ? " (dirty)" : ""}` : `${name} unknown`
  );
  return [
    `Master checklist (${m.app}): ${count("passed")} of ${rows.length} passed, ${count("failed")} failed, ${count("needs_person")} need a person.`,
    "",
    `Master file \`${rep.masterFile}\` (sha256 \`${m.sha256.slice(0, 12)}\`); repos: ${repos.join(", ")}`,
    "",
    ...(rep.startMissing
      ? ["**Weaker check:** the master checklist's starting set is missing, so items were checked against run.json's own list of ids, not their starting wording.", ""]
      : []),
  ];
}

/**
 * A requested entry as one bullet, for the report and for what `serve` prints.
 * `coverRequests` redacted the note line by line. Redacting it again as one
 * line would drop everything after a header such as `Cookie:`.
 */
export function requestLine(r: CoverRequest): string {
  return `- ${redact(r.text)}${r.note ? `: ${r.note}` : ""}`;
}

/** The one-page report, markdown. Every count comes from the run, never from an agent's prose. */
export function reportMarkdown(rep: Report, link: EvidenceLink = () => undefined): string {
  const { run, counts: c } = rep;
  const commit = `\`${run.commit.slice(0, 7)}\`${run.dirty ? " with uncommitted changes" : ""}`;
  const headNote = sameCommit(rep.head, run.commit) ? "" : `; HEAD is now \`${rep.head.slice(0, 7)}\`${rep.headDirty ? " (dirty)" : ""}`;
  const roles = run.roles.separate
    ? `Reviewer and verifier ran as separate agents${run.roles.reviewer || run.roles.verifier ? ` (${[run.roles.reviewer, run.roles.verifier].filter(Boolean).join(", ")})` : ""}.`
    : "**Roles run in one context:** the review was not independent of the implementer.";
  const lines = [
    `## ${run.title}`,
    "",
    `**${c.failed} failed · ${c.needs_person} need a person · ${
      c.carried ? `${c.passed + c.carried} passed (${c.carried} carried over)` : `${c.passed} passed`
    } · ${c.skipped} skipped${c.after_release ? ` · ${c.after_release} after release` : ""}** · ${c.not_covered} not covered${rep.requested.length ? ` (${rep.requested.length} requested)` : ""}${
      c.person_checked ? ` · ${c.person_checked} decided by a person` : ""
    }`,
    "",
    ...masterLines(rep),
    `Run on ${commit} (branch \`${run.branch}\`)${rep.repo ? ` in ${rep.repo}` : ""}${headNote}. ${roles}${run.rounds ? ` ${run.rounds} verify round${run.rounds > 1 ? "s" : ""}.` : ""}`,
    "",
  ];
  const section = (title: string, bucket: Bucket, empty: string) => {
    const rows = rep.items.filter((i) => i.bucket === bucket);
    lines.push(`### ${title} (${rows.length})`, "");
    lines.push(rows.length ? rows.map((r) => reportLine(r, link)).join("\n") : `_${empty}_`, "");
  };
  section("Failed", "failed", "None.");
  section("Needs a person", "needs_person", "None.");
  section("Passed", "passed", "None.");
  if (run.since || c.carried) section("Carried over", "carried", "None.");
  if (c.after_release) {
    lines.push(`### After release (${c.after_release})`, "");
    lines.push("_Can only be checked once the release is public. Tick them on the page after publishing (serve this run again), then run report._", "");
    lines.push(rep.items.filter((i) => i.bucket === "after_release").map((r) => reportLine(r, link)).join("\n"), "");
  }
  if (rep.requested.length) {
    lines.push(`### Requested, not covered yet (${rep.requested.length})`, "", ...rep.requested.map(requestLine), "");
  }
  const asked = new Set(rep.requested.map((r) => r.text));
  const left = run.not_covered.filter((x) => !asked.has(x));
  if (left.length || !asked.size) {
    lines.push(`### Not covered (lower risk) (${left.length})`, "");
    lines.push(left.length ? left.map((x) => `- ${redact(x)}`).join("\n") : "_None: the reviewer listed no lower-risk checks it left out._", "");
  }
  section("Skipped", "skipped", "None.");
  if (run.retired?.length) {
    lines.push(`### Retired (${run.retired.length})`, "");
    lines.push(
      run.retired.map((r) => `- ${redact(r.text)}: ${redact(r.reason)}${r.merged_into ? ` (merged into ${redact(r.merged_into)})` : ""}`).join("\n"),
      "",
    );
  }
  lines.push("<sub>vibe-sanity: statuses need evidence, checked by the tool. It can't prove the evidence shows what the agent says it shows.</sub>", "");
  return lines.join("\n");
}

/** A new run's file: no items yet; the reviewer fills them in. */
export function newRun(fields: { title: string; branch: string; commit: string; dirty: boolean }): Run {
  return {
    schema_version: SCHEMA_VERSION,
    title: fields.title,
    branch: fields.branch,
    commit: fields.commit,
    dirty: fields.dirty,
    created_at: new Date().toISOString(),
    how_to_run: "",
    roles: { separate: true },
    rounds: 0,
    sections: [],
    not_covered: [],
  };
}

/** The run folder's name for a branch and commit. */
export function runFolderName(branch: string, commit: string): string {
  const b = branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "detached";
  return `${b}-${commit.slice(0, 7)}`;
}

/** Makes a path relative to the run folder, for messages. */
export function inRun(dir: string, path: string): string {
  return relative(dir, path) || ".";
}
