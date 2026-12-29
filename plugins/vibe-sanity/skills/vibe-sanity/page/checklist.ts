/**
 * vibe-sanity — turn a markdown manual-test checklist into one
 * self-contained HTML page with checkboxes, so a human can tick tests off in
 * a browser while they work through them.
 *
 * Input markdown:
 *
 *   # Title                     page title (first H1)
 *   Any paragraph               intro text, shown under the title
 *   ## Section                  a group of tests
 *   - Test step                 a checkbox
 *     - Detail                  a numbered step of the test above
 *   Plain line in a section     a note shown above the section's tests
 *
 * `- [ ]` and `- [x]` prefixes are accepted and the box state ignored. Inline
 * `code`, **bold** and [links](url) are rendered; everything else is escaped.
 *
 * An optional results file records tests Claude ran itself: each matched item
 * shows a "Claude: pass/fail/skip" badge with Claude's note, and a pass starts
 * ticked. Your own ticks and notes override it. A result can also carry
 * `evidence` (an HTTP request and response, shown in a collapsible block) and
 * a `gif` (a recording of a browser test, linked and previewable inline).
 *
 * A result's status is pass, fail, skip or covered. "covered" means automated
 * tests cover the item but nobody has seen it work in the real app: it shows a
 * "Covered by tests" badge and, unlike a pass, starts unticked, so a person
 * still checks it.
 *
 * Each test can be ticked, marked as a problem (tested, and something is
 * wrong), marked skipped (not tested, on purpose) or given a note. The page
 * keeps that in localStorage, keyed by the checklist's path (or its title), so a
 * reload keeps progress.
 * "Hide completed" and "Hide skipped" filter them out. "Copy results" puts a
 * markdown summary on the clipboard, problems first, ready to paste into a PR.
 *
 * `serve` serves the same page from a local server instead of a file. Every
 * tick and note is saved to a results file (JSON and markdown) next to the
 * checklist as it changes, so Claude can read them, and "Send to
 * Claude" ends the method, so a run in the background reports back by itself.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export interface AgentResult {
  status: "pass" | "fail" | "skip" | "covered" | "blocked" | "needs_human" | "after_release";
  note: string;
  evidence?: string;
  gif?: string;
  video?: string;
  /** Badge text for a check carried over from an earlier run. */
  carried?: string;
  /** Starts ticked: a carried pass. */
  startDone?: boolean;
}

export interface Item {
  /** A run item's id: the page stores its state under it. Unset in a markdown checklist, which uses positions. */
  id?: string;
  text: string;
  children: Item[];
  /**
   * How to do the check, shown as a numbered list under it: no checkboxes
   * and no blocks in the progress bar, since the check's one status covers
   * them. A step's number can be marked as followed; with every step
   * followed, the check ticks itself. A run's steps and a markdown
   * checklist's nested bullets both come here.
   */
  steps?: string[];
  agent?: AgentResult;
  /** One muted line under the check: when it joined the master checklist, from where, and why. */
  provenance?: string;
}

export interface Section {
  heading: string;
  notes: string[];
  items: Item[];
}

export interface Checklist {
  title: string;
  intro: string[];
  sections: Section[];
  /**
   * The reviewer's lower-risk checks that nobody ran. Shown as a collapsed
   * list under the intro, so the gap is stated without crowding the checks.
   * Undefined for a plain markdown checklist, which has no such list.
   */
  notCovered?: string[];
  /** The collapsed list's title, when "Not covered (lower risk)" is not what it holds. */
  notCoveredLabel?: string;
  /** The person may mark Not covered entries to be covered, kept under `coverKey`. Off where no reviewer would act on it. */
  coverable?: boolean;
  /** Steps as plain numbered text: for a page where ticking means something other than "tested". */
  plainSteps?: boolean;
  /** Checks from the earlier run that no longer apply, shown collapsed like Not covered. */
  retired?: { text: string; reason: string }[];
  /** Checks the person may add to the master checklist, ticked under `promote:<id>`. */
  promote?: { id: string; text: string; area: string; reason: string }[];
  /**
   * What the page's browser storage is keyed by: the run folder's or the
   * markdown file's absolute path, so two checklists with the same title never
   * share ticks. The title when unset.
   */
  key?: string;
  /** The run folder's or file's absolute path: the server's preferred port comes from it. */
  home?: string;
  /** Details in one muted line above the title: repo, PR or branch, commit, date. Empty for a file outside a repo. */
  meta?: string[];
  /** The repo's name, added to the browser tab's title. */
  repo?: string;
  /** A label above the title that says what kind of list this is, such as "Master sanity checklist". */
  badge?: string;
}

const BULLET = /^(\s*)[-*]\s+(?:\[[ xX]\]\s+)?(.*)$/;

export function parseChecklist(markdown: string): Checklist {
  const list: Checklist = { title: "Test checklist", intro: [], sections: [] };
  let section: Section | undefined;
  let titleSeen = false;
  // The test the last bullet belongs to. A bullet indented under it is one
  // of its steps, however deep; the next bullet at its depth or less is a new test.
  let test: { indent: number; item: Item } | undefined;

  for (const raw of markdown.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      continue;
    }
    const h1 = line.match(/^#\s+(.*)$/);
    if (h1 && !titleSeen) {
      list.title = h1[1].trim();
      titleSeen = true;
      continue;
    }
    const h2 = line.match(/^#{2,6}\s+(.*)$/);
    if (h2) {
      section = { heading: h2[1].trim(), notes: [], items: [] };
      list.sections.push(section);
      test = undefined;
      continue;
    }
    const bullet = line.match(BULLET);
    if (bullet) {
      if (!section) {
        section = { heading: "Tests", notes: [], items: [] };
        list.sections.push(section);
      }
      const indent = bullet[1].replace(/\t/g, "  ").length;
      if (test && indent > test.indent) {
        (test.item.steps ??= []).push(bullet[2].trim());
        continue;
      }
      const item: Item = { text: bullet[2].trim(), children: [] };
      section.items.push(item);
      test = { indent, item };
      continue;
    }
    // A plain line indented under a bullet continues that bullet's text: the last step's, else the test's.
    if (test && /^\s+/.test(line)) {
      const steps = test.item.steps;
      if (steps?.length) steps[steps.length - 1] += ` ${line.trim()}`;
      else test.item.text += ` ${line.trim()}`;
      continue;
    }
    test = undefined;
    (section ? section.notes : list.intro).push(line.trim());
  }
  return list;
}

/** A short id for a checklist's key: the server and its page compare it, so a page never saves to another checklist's server. */
export function keyId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** The page state key of a Not covered entry's "cover this" mark: by its text, as entries have no id. */
export function coverKey(text: string): string {
  return `cover:${keyId(text)}`;
}

export function countItems(items: Item[]): number {
  return items.reduce((n, i) => n + 1 + countItems(i.children), 0);
}

function allItems(list: Checklist): Item[] {
  const out: Item[] = [];
  const walk = (items: Item[]) =>
    items.forEach((i) => {
      out.push(i);
      walk(i.children);
    });
  list.sections.forEach((s) => walk(s.items));
  return out;
}

/** One test as the page tracks it: its id is the page's data-id. */
export interface IndexedItem {
  id: string;
  section: string;
  text: string;
  depth: number;
  agent?: AgentResult;
}

/** Every test in page order, with the ids the page stores progress under. */
export function itemIndex(list: Checklist): IndexedItem[] {
  const out: IndexedItem[] = [];
  const walk = (items: Item[], prefix: string, section: string, depth: number) =>
    items.forEach((item, i) => {
      const id = item.id ?? `${prefix}.${i}`;
      out.push({ id, section, text: item.text, depth, agent: item.agent });
      walk(item.children, id, section, depth + 1);
    });
  list.sections.forEach((s, i) => walk(s.items, String(i), s.heading, 0));
  return out;
}

/** What the page saves per test id. */
/** steps: the indexes of the steps marked as followed. */
/** commit: on a master item's tick, the HEAD it was made on; set by serve, never by the page. */
export type PageState = Record<string, { done?: boolean; skipped?: boolean; problem?: boolean; note?: string; seeded?: boolean; steps?: number[]; commit?: string }>;

/** The page's saved state, or null when it is not one. */
export function parsePageState(raw: unknown): PageState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  for (const v of Object.values(raw)) {
    if (!v || typeof v !== "object") return null;
    const { done, skipped, problem, note, seeded, steps, commit } = v as Record<string, unknown>;
    if ([done, skipped, problem, seeded].some((b) => b !== undefined && typeof b !== "boolean")) return null;
    if (note !== undefined && typeof note !== "string") return null;
    if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/.test(commit))) return null;
    if (steps !== undefined && !(Array.isArray(steps) && steps.every((n) => Number.isInteger(n) && n >= 0))) return null;
  }
  return raw as PageState;
}

export type Outcome = "done" | "problem" | "skipped" | "open";

export interface ResultsSummary {
  title: string;
  /** Who ran the tests the results file credits. */
  agent: string;
  counts: Record<Outcome, number>;
  items: {
    id: string;
    section: string;
    text: string;
    outcome: Outcome;
    note: string;
    agent?: { status: AgentResult["status"]; note: string };
  }[];
}

/**
 * The person's results, for the agent to read. A test with no saved state
 * falls back to what the page starts it at: ticked for the agent's pass,
 * skipped for its skip, otherwise open.
 */
export function summarize(list: Checklist, state: PageState, agent = "Agent"): ResultsSummary {
  const counts: Record<Outcome, number> = { done: 0, problem: 0, skipped: 0, open: 0 };
  const items = itemIndex(list).map((it) => {
    const st = state[it.id];
    const outcome: Outcome = st
      ? st.problem ? "problem" : st.done ? "done" : st.skipped ? "skipped" : "open"
      : it.agent?.status === "pass" ? "done" : it.agent?.status === "skip" ? "skipped" : "open";
    counts[outcome]++;
    return {
      id: it.id,
      section: it.section,
      text: it.text,
      outcome,
      note: st?.note?.trim() ?? "",
      ...(it.agent ? { agent: { status: it.agent.status, note: it.agent.note } } : {}),
    };
  });
  return { title: list.title, agent, counts, items };
}

/** The same results as markdown, problems first, then every test by section. */
export function summaryMarkdown(sum: ResultsSummary): string {
  const c = sum.counts;
  const lines = [
    `## ${sum.title}`,
    "",
    `${c.done} done, ${c.problem} problems, ${c.skipped} skipped, ${c.open} not done yet`,
    "",
  ];
  const problems = sum.items.filter((i) => i.outcome === "problem");
  if (problems.length) {
    lines.push("### Problems");
    for (const p of problems) lines.push(`- ${p.text}${p.note ? `\n  > ${p.note.replace(/\n/g, " ")}` : ""}`);
    lines.push("");
  }
  let section = "";
  for (const i of sum.items) {
    if (i.section !== section) {
      section = i.section;
      lines.push(`### ${section}`);
    }
    const mark = i.outcome === "done" ? "x" : " ";
    const tag = i.outcome === "problem" ? " (problem)" : i.outcome === "skipped" ? " (skipped)" : "";
    lines.push(`- [${mark}] ${i.text}${tag}`);
    if (i.agent) lines.push(`  > ${sum.agent} (${i.agent.status}): ${i.agent.note}`);
    if (i.note) lines.push(`  > ${i.note.replace(/\n/g, " ")}`);
  }
  return lines.join("\n") + "\n";
}

export interface ResultEntry {
  /** Case-insensitive text that appears in exactly one checklist item. */
  match: string;
  /** pass: seen working; fail: seen broken; skip: not run; covered: automated tests only. */
  status: AgentResult["status"];
  note: string;
  /** What proves it, e.g. the HTTP request and response of a backend test. */
  evidence?: string;
  /** Recording of a browser test; ~ and paths relative to the results file resolve. */
  gif?: string;
  /** The same recording as a video (mp4), resolved like gif. */
  video?: string;
}

const STATUSES = ["pass", "fail", "skip", "covered", "blocked", "needs_human", "after_release"];

/** A results file's entries, checked; a bad entry throws with its position. */
export function parseResults(raw: unknown): ResultEntry[] {
  if (!Array.isArray(raw)) throw new Error("Results must be a JSON array");
  return raw.map((r, i) => {
    const bad = (why: string) => new Error(`Result ${i}: ${why}`);
    if (!r || typeof r !== "object") throw bad("not an object");
    if (typeof r.match !== "string" || !r.match) throw bad("match must be non-empty text");
    if (!STATUSES.includes(r.status)) throw bad(`status must be one of ${STATUSES.join(", ")}`);
    for (const key of ["note", "evidence", "gif", "video"]) {
      if (r[key] !== undefined && typeof r[key] !== "string") throw bad(`${key} must be text`);
    }
    return { ...r, note: r.note ?? "" };
  });
}

/**
 * Attach results from an automated run to the items they name. Each entry
 * must match exactly one item, so a vague match fails loudly instead of
 * ticking the wrong test.
 */
export function applyResults(list: Checklist, results: ResultEntry[]): void {
  const items = allItems(list);
  const problems: string[] = [];
  for (const r of results) {
    const needle = r.match.toLowerCase();
    const hits = items.filter((i) => i.text.toLowerCase().includes(needle));
    if (hits.length !== 1) {
      problems.push(`"${r.match}" matched ${hits.length} items`);
      continue;
    }
    hits[0].agent = {
      status: r.status,
      note: r.note,
      evidence: r.evidence,
      gif: r.gif,
      video: r.video,
    };
  }
  if (problems.length) {
    throw new Error(`Results must each match one item: ${problems.join("; ")}`);
  }
}

export function resolvePath(
  path: string,
  baseDir: string,
  home: string,
): string {
  if (path.startsWith("~/")) {
    return `${home}/${path.slice(2)}`;
  }
  return path.startsWith("/") ? path : `${baseDir}/${path}`;
}

function fileUrl(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Where the page loads a recording from: a file URL in a saved page, the server's own path when served. */
export type MediaUrl = (path: string) => string;

// The page's styles live beside this file, so they can be edited as CSS.
const PAGE_CSS = readFileSync(new URL("./page.css", import.meta.url), "utf8");

interface RenderContext {
  plainSteps?: boolean;
  media: MediaUrl;
  /** Who ran the tests, as the badges and the Done button name them. */
  agent: string;
  /** Whether the server can put a file on the clipboard (macOS only). */
  copyFiles: boolean;
}

function renderAgent(result: AgentResult, ctx: RenderContext): string {
  const { media } = ctx;
  const evidence = result.evidence
    ? `<details><summary>evidence</summary><pre>${escapeHtml(result.evidence)}</pre></details>`
    : "";
  // The GIF is linked, not embedded, so the page stays small; the preview
  // loads only when opened.
  // A video, when there is one, is shown in place of the GIF: it can be
  // paused and scrubbed, which a reviewer needs to see a quick step.
  // Served, each recording gets a copy button: the server puts the file itself
  // on the clipboard, since a browser can only copy text and PNG images.
  const link = (path: string) => {
    const url = escapeHtml(media(path));
    const copy = ctx.copyFiles && url.startsWith("/media/")
      ? ` <button type="button" class="copy-media" data-src="${url}">copy</button>`
      : "";
    return `<a href="${url}" target="_blank">${escapeHtml(path)}</a>${copy}`;
  };
  const recording = result.video
    ? `<details><summary>recording</summary><video controls preload="none" src="${
      escapeHtml(media(result.video))
    }"></video><div class="media-link">${link(result.video)}</div>${
      result.gif ? `<div class="media-link">${link(result.gif)}</div>` : ""
    }</details>`
    : result.gif
    ? `<details><summary>recording</summary><img loading="lazy" src="${
      escapeHtml(media(result.gif))
    }" alt="Recording of this test"><div class="media-link">${link(result.gif)}</div></details>`
    : "";
  const badge = result.status === "covered"
    ? "Covered by tests"
    : result.status === "needs_human"
    ? "Needs a person"
    : result.status === "after_release"
    ? "After release"
    : `${escapeHtml(ctx.agent)}: ${result.status}`;
  const carried = result.carried
    ? ` <span class="badge badge-carried">${escapeHtml(result.carried)}</span>`
    : "";
  return `<div class="agent agent-${result.status}"><span class="badge">${badge}</span>${carried} ${
    escapeHtml(result.note)
  }${evidence}${recording}</div>`;
}

function renderItems(items: Item[], prefix: string, ctx: RenderContext, depth = 0): string {
  if (!items.length) {
    return "";
  }
  const rows = items.map((item, i) => {
    const id = item.id ?? `${prefix}.${i}`;
    const a = item.agent;
    // Progress is stored by id; data-text carries the raw markdown for the
    // copied summary.
    const data = [
      `data-id="${escapeHtml(id)}" data-depth="${depth}"`,
      `data-text="${escapeHtml(item.text)}"`,
      a ? `data-agent="${a.status}" data-agent-note="${escapeHtml(a.note)}"` : "",
      a?.startDone ? `data-start-done="1"` : "",
      a?.gif ? `data-agent-gif="${escapeHtml(a.gif)}"` : "",
      a?.video ? `data-agent-video="${escapeHtml(a.video)}"` : "",
    ].filter(Boolean).join(" ");
    // A test with steps under it folds them away.
    const stepCount = countItems(item.children) + (item.steps?.length ?? 0);
    const fold = stepCount
      ? `<button type="button" class="fold" aria-expanded="true" aria-label="Show or hide steps"><i class="chev"></i></button>`
      : `<span class="fold-spacer"></span>`;
    const steps = stepCount
      ? `<span class="steps">${stepCount} ${stepCount === 1 ? "step" : "steps"}</span>`
      : "";
    return `<li ${data}>
  <div class="row">
    ${fold}
    <label><input type="checkbox"><span>${inline(item.text)}${steps}</span></label>
    <div class="actions">
      <button type="button" class="problem-toggle" data-key="!" aria-keyshortcuts="Shift+1" title="Tested, and something is wrong: say what in the note">Problem</button>
      <button type="button" class="skip-toggle" data-key="s" aria-keyshortcuts="s" title="Not tested, on purpose">Skip</button>
      <button type="button" class="note-toggle" data-key="n" aria-keyshortcuts="n" title="Add a note">Note</button>
    </div>
  </div>
  ${item.provenance ? `<p class="provenance">${inline(item.provenance)}</p>` : ""}
  ${a ? renderAgent(a, ctx) : ""}
  ${
    item.steps?.length && ctx.plainSteps
      ? `<ol class="plain-steps">${item.steps.map((s) => `<li>${inline(s)}</li>`).join("")}</ol>`
      : item.steps?.length
      ? `<ol class="how">${item.steps
        .map((s, n) => `<li><button type="button" class="step" aria-pressed="false" aria-label="Step ${n + 1} followed">${n + 1}</button><span>${inline(s)}</span></li>`)
        .join("")}</ol>`
      : ""
  }
  <textarea class="note" placeholder="What you saw: ids, steps, anything odd" hidden></textarea>
  ${renderItems(item.children, id, ctx, depth + 1)}
</li>`;
  });
  return `<ul>${rows.join("\n")}</ul>`;
}

/** The "Not covered" list: collapsed, one bullet per check, with its count. */
function renderNotCovered(items: string[], label = "Not covered (lower risk)", coverable = false): string {
  if (!items.length) {
    return `<p><strong>Not covered (lower risk):</strong> none listed by the reviewer.</p>`;
  }
  return `<details class="not-covered">
<summary>${escapeHtml(label)} <span class="count">${items.length}</span>${coverable ? '<span class="cover-count"></span>' : ""}</summary>
<ul${coverable ? ' class="coverable"' : ""}>${items.map((x) => (coverable ? renderCoverable(x) : `<li>${inline(x)}</li>`)).join("\n")}</ul>
</details>`;
}

/** An entry the person can ask for. A toggle, not a checkbox: a tick on this page means "tested". */
function renderCoverable(text: string): string {
  return `<li data-cover="${coverKey(text)}" data-text="${escapeHtml(text)}">
  <button type="button" class="cover-toggle" aria-pressed="false">Cover this</button>
  <div><span>${inline(text)}</span><textarea class="cover-note" aria-label="Note for this check" placeholder="What to check, if it isn't obvious" hidden></textarea></div>
</li>`;
}

/** The "Retired" list: checks from the earlier run that were dropped, collapsed. */
function renderRetired(items: { text: string; reason: string }[]): string {
  return `<details class="retired">
<summary>Retired checks <span class="count">${items.length}</span></summary>
<ul>${items.map((x) => `<li>${inline(x.text)}: ${inline(x.reason)}</li>`).join("\n")}</ul>
</details>`;
}

/** The candidates for the master checklist: open, unticked, and no part of the progress counts. */
function renderPromote(items: NonNullable<Checklist["promote"]>): string {
  return `<details class="promote" open>
<summary>Promote to master checklist <span class="count">${items.length}</span></summary>
<ul>${
    items.map((x) =>
      `<li data-promote="${escapeHtml(x.id)}">
  <label><input type="checkbox"><span>${inline(x.text)}<small><b>${inline(x.area)}</b>: ${inline(x.reason)}</small></span></label>
</li>`
    ).join("\n")
  }</ul>
</details>`;
}

/**
 * The page. `served` is for `serve`: the page then loads and saves its state
 * through the local server, and offers "Send to <agent>" in the dock.
 */
export function renderHtml(
  list: Checklist,
  opts: { served?: boolean; theme?: "dark" | "light" | null; media?: MediaUrl; agent?: string; copyFiles?: boolean; restart?: string } = {},
): string {
  const served = !!opts.served;
  const ctx: RenderContext = {
    media: opts.media ?? fileUrl,
    agent: opts.agent || "Agent",
    copyFiles: opts.copyFiles ?? process.platform === "darwin",
    plainSteps: list.plainSteps,
  };
  const intro = [
    ...list.intro.map((p) => `<p>${inline(p)}</p>`),
    ...(list.notCovered ? [renderNotCovered(list.notCovered, list.notCoveredLabel, list.coverable)] : []),
    ...(list.retired?.length ? [renderRetired(list.retired)] : []),
  ].join("\n");
  const sections = list.sections.map((s, i) =>
    `<section data-heading="${escapeHtml(s.heading)}" data-index="${i}">
<button type="button" class="section-head" aria-expanded="true">
  <i class="chev"></i><h2>${inline(s.heading)}</h2>
  <span class="count"></span><span class="mini"><i></i></span>
</button>
<div class="section-body">
${s.notes.map((n) => `<p class="section-note">${inline(n)}</p>`).join("\n")}
${renderItems(s.items, String(i), ctx)}
</div>
</section>`
  ).join("\n");
  const agent = escapeHtml(ctx.agent);

  return `<!DOCTYPE html>
<html lang="en"${served && opts.theme ? ` data-theme="${opts.theme}"` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(list.repo ? `${list.title} · ${list.repo}` : list.title)}</title>
${
    served
      ? ""
      : `<script>
// A theme picked with the t key; without one the page follows the system. Served, the server keeps it for every checklist and puts it on <html>.
try { const t = localStorage.getItem('vibe-sanity:theme'); if (t) document.documentElement.dataset.theme = t; } catch {}
</script>
`
  }<style>
${PAGE_CSS}
</style>
</head>
<body>
<header>
${served ? `<div class="banner banner-stopped" id="server-stopped" role="alert" hidden>The server has stopped. Your ticks and notes are kept in this browser. ${
  opts.restart
    ? `Ask ${escapeHtml(opts.agent || "Agent")} to run <code id="restart-cmd">${escapeHtml(opts.restart)}</code> <button type="button" class="copy-cmd">copy</button> then reload this page to save them.`
    : `Ask ${escapeHtml(opts.agent || "Agent")} to serve this checklist again, then reload this page to save them.`
}</div>
<div class="banner banner-expiring" id="server-expiring" role="status" hidden></div>` : ""}
  <div class="head">
    ${list.badge ? `<p class="list-badge">${escapeHtml(list.badge)}</p>` : ""}
    ${list.meta?.length ? `<p class="meta">${list.meta.map(escapeHtml).join('<span aria-hidden="true"> / </span>')}</p>` : ""}
    <div class="title-row">
      <h1>${inline(list.title)}</h1>
      <span class="tally" id="summary"></span>
    </div>
    <div class="strip" id="progress" role="group" aria-label="Progress: one block per test, select one to go to it"></div>
    <div class="strip-label" id="strip-label"></div>
    <div class="tools">
      <button type="button" class="toggle" id="hide-done" aria-pressed="false">Hide completed<span class="hidden-count"></span></button>
      <button type="button" class="toggle" id="hide-skipped" aria-pressed="false">Hide skipped<span class="hidden-count"></span></button>
      <button type="button" id="fold-all">Collapse all</button>
      <span class="spacer"></span>
      <button type="button" id="copy">Copy results</button>
      <button type="button" id="reset">Reset</button>
    </div>
  </div>
</header>
<main>
<div class="intro">
${intro}
</div>
${sections}
${list.promote?.length ? renderPromote(list.promote) : ""}
</main>
<footer class="dock${served ? "" : " static"}">
  <span class="keys" aria-hidden="true">
    <span><kbd>j</kbd><kbd>k</kbd> move</span>
    <span><kbd>x</kbd> done</span>
    <span><kbd>f</kbd> fold section</span>
    <span><kbd>h</kbd> hide done</span>
    <span><kbd>c</kbd> copy results</span>
    <span><kbd>t</kbd> theme</span>
  </span>
  ${
    served
      ? `<span id="saved"></span><button type="button" id="finish" aria-keyshortcuts="Meta+Enter Control+Enter">Send to ${agent}<kbd aria-hidden="true">⌘↵</kbd></button>`
      : ""
  }
</footer>
<script>
(async () => {
  const KEY = 'vibe-sanity:' + ${JSON.stringify(list.key ?? list.title)};
  const UNSAVED = KEY + ':unsaved';
  const SERVED = ${served ? "true" : "false"};
  // The server says which checklist it serves; another one's answer counts as stopped.
  const SERVER_KEY = ${JSON.stringify(keyId(list.key ?? list.title))};
  const AGENT = ${JSON.stringify(ctx.agent)};
  const state = JSON.parse(localStorage.getItem(KEY) || '{}');
  // Served, the file the server keeps is the record: it wins over this
  // browser's copy, unless this browser has changes the server never got
  // (it had stopped). Those are pushed again below.
  let restored = false;
  if (SERVED) {
    restored = localStorage.getItem(UNSAVED) === '1' && Object.keys(state).length > 0;
    if (!restored) {
      try {
        const r = await fetch('/state');
        if (r.ok) {
          const remote = await r.json();
          if (remote && Object.keys(remote).length) {
            for (const k of Object.keys(state)) delete state[k];
            Object.assign(state, remote);
          }
        }
      } catch (e) { /* the server is gone; carry on with this browser's copy */ }
    }
  }
  const items = [...document.querySelectorAll('li[data-id]')];
  const sectionsEl = [...document.querySelectorAll('section')];
  const savedLabel = document.getElementById('saved');
  let pending = null;

  // The heartbeat: a banner when the server has stopped, and a softer one
  // when it is about to stop for lack of activity. A ping is not activity.
  const stoppedBanner = document.getElementById('server-stopped');
  const expiringBanner = document.getElementById('server-expiring');
  const stopped = () => { stoppedBanner.hidden = false; expiringBanner.hidden = true; };
  // 410: the run's folder was removed or replaced. Serving it again would not bring these ticks back.
  const checkGone = (r) => {
    if (r.status === 410) stoppedBanner.textContent = 'This run was removed or replaced by another one, so ticks on this page can no longer be saved.';
    return r;
  };
  const ping = () => fetch('/ping')
    .then(checkGone)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no server'))))
    .then((p) => {
      if (p.key !== SERVER_KEY) throw new Error('another checklist');
      stoppedBanner.hidden = true;
      const at = new Date(p.expires_at);
      const soon = at.getTime() - Date.now() < 30 * 60 * 1000;
      const hhmm = String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
      expiringBanner.textContent = 'The server stops at ' + hhmm + ' unless something changes on this page.';
      expiringBanner.hidden = !soon;
    })
    .catch(stopped);
  if (SERVED) { ping(); setInterval(ping, 20000); }
  // Sent a moment after the last change, so typing a note is one save, not one per key.
  let changes = 0;
  const push = () => {
    const sent = changes;
    return fetch('/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-vibe-sanity-key': SERVER_KEY }, body: JSON.stringify(state) })
    .then(checkGone)
    .then((r) => {
      // 409: the server at this address serves another checklist now.
      if (r.status === 409 || !r.ok) throw new Error('not saved');
      if (changes === sent) localStorage.removeItem(UNSAVED);
      savedLabel.textContent = restored ? 'Restored unsaved changes' : 'Saved';
      restored = false;
    })
    .catch(() => { savedLabel.textContent = 'Not saved'; stopped(); ping(); });
  };
  const save = () => {
    localStorage.setItem(KEY, JSON.stringify(state));
    if (!SERVED) return;
    // Cleared once the server has it; until then this browser's copy is the newer one.
    localStorage.setItem(UNSAVED, '1');
    changes++;
    savedLabel.textContent = 'Saving…';
    clearTimeout(pending);
    pending = setTimeout(push, 400);
  };

  // What is folded shut: sections by index, tests by id. Kept per checklist.
  const folds = JSON.parse(localStorage.getItem(KEY + ':folds') || '{}');
  const setFold = (el, key, shut) => {
    el.classList.toggle('folded', shut);
    const btn = el.matches('section') ? el.querySelector(':scope > .section-head') : el.querySelector(':scope > .row .fold');
    btn.setAttribute('aria-expanded', String(!shut));
    if (shut) folds[key] = true; else delete folds[key];
    localStorage.setItem(KEY + ':folds', JSON.stringify(folds));
  };
  for (const s of sectionsEl) {
    const key = 's' + s.dataset.index;
    setFold(s, key, !!folds[key]);
    s.querySelector(':scope > .section-head').addEventListener('click', () => setFold(s, key, !s.classList.contains('folded')));
  }
  for (const li of items) {
    const btn = li.querySelector(':scope > .row .fold');
    if (!btn) continue;
    setFold(li, li.dataset.id, !!folds[li.dataset.id]);
    btn.addEventListener('click', () => setFold(li, li.dataset.id, !li.classList.contains('folded')));
  }
  const foldAll = document.getElementById('fold-all');
  const syncFoldAll = () => {
    foldAll.textContent = sectionsEl.every((s) => s.classList.contains('folded')) ? 'Expand all' : 'Collapse all';
  };
  foldAll.addEventListener('click', () => {
    const shut = foldAll.textContent === 'Collapse all';
    for (const s of sectionsEl) setFold(s, 's' + s.dataset.index, shut);
    syncFoldAll();
  });
  for (const s of sectionsEl) s.querySelector(':scope > .section-head').addEventListener('click', syncFoldAll);
  syncFoldAll();

  // A skipped test, or one with a problem, is settled like a done one: it
  // counts toward progress, but is reported separately.
  const OPEN = 'li[data-id]:not(.done):not(.skipped):not(.problem)';
  // An open after-release check can't be done before publishing: it is neither settled nor to go.
  const LATER = OPEN + '[data-agent="after_release"]';
  const hiding = {
    done: localStorage.getItem(KEY + ':hideDone') === '1',
    skipped: localStorage.getItem(KEY + ':hideSkipped') === '1',
  };
  const hideButtons = { done: document.getElementById('hide-done'), skipped: document.getElementById('hide-skipped') };

  // Opens whatever hides a test, scrolls to it, and gives it a moment's glow.
  function reveal(li) {
    for (const kind of ['done', 'skipped']) {
      if (hiding[kind] && li.classList.contains(kind)) {
        hiding[kind] = false;
        hideButtons[kind].setAttribute('aria-pressed', 'false');
        localStorage.setItem(KEY + (kind === 'done' ? ':hideDone' : ':hideSkipped'), '0');
      }
    }
    refresh();
    for (let el = li.parentElement; el; el = el.parentElement) {
      if (el.matches('li.folded')) setFold(el, el.dataset.id, false);
      if (el.matches('section.folded')) setFold(el, 's' + el.dataset.index, false);
    }
    syncFoldAll();
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    li.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    li.classList.remove('flash');
    void li.offsetWidth;
    li.classList.add('flash');
    li.querySelector(':scope > .row input').focus({ preventScroll: true });
  }

  // One block per test in the progress strip, grouped by section. Hover names
  // the test; selecting it goes there.
  const stripLabel = document.getElementById('strip-label');
  const segments = new Map();
  for (const s of sectionsEl) {
    const group = document.createElement('div');
    group.className = 'group';
    const tests = [...s.querySelectorAll('li[data-id]')];
    group.style.setProperty('--n', String(tests.length));
    for (const li of tests) {
      const seg = document.createElement('button');
      seg.type = 'button';
      seg.setAttribute('aria-label', li.dataset.text);
      const name = s.dataset.heading + ': ' + li.dataset.text;
      seg.addEventListener('mouseenter', () => { stripLabel.textContent = name; });
      seg.addEventListener('focus', () => { stripLabel.textContent = name; });
      seg.addEventListener('mouseleave', () => { stripLabel.textContent = ''; });
      seg.addEventListener('click', () => reveal(li));
      group.appendChild(seg);
      segments.set(li, seg);
    }
    document.getElementById('progress').appendChild(group);
  }

  function refresh() {
    let done = 0, skipped = 0, problems = 0;
    for (const li of items) {
      const st = state[li.dataset.id] || {};
      li.classList.toggle('done', !!st.done);
      li.classList.toggle('skipped', !!st.skipped);
      li.classList.toggle('problem', !!st.problem);
      // Its steps: followed ones hide with done tests.
      li.querySelectorAll(':scope > ol.how > li').forEach((el, n) => {
        const on = (st.steps || []).includes(n);
        el.classList.toggle('followed', on);
        el.classList.toggle('gone', on && hiding.done);
        el.querySelector('.step').setAttribute('aria-pressed', String(on));
      });
      if (st.done) done++;
      if (st.skipped) skipped++;
      if (st.problem) problems++;
    }
    // A test hides only when it matches an active filter and every step under
    // it hides too, so an open step is never hidden with its parent. Children
    // come after their parent in the DOM, so walk backwards.
    const hidesSelf = (li) =>
      (hiding.done && li.classList.contains('done')) ||
      (hiding.skipped && li.classList.contains('skipped'));
    for (const li of [...items].reverse()) {
      const kids = li.querySelectorAll(':scope > ul > li');
      li.classList.toggle('gone', hidesSelf(li) && [...kids].every((k) => k.classList.contains('gone')));
    }
    for (const s of sectionsEl) {
      const all = s.querySelectorAll('li[data-id]').length - s.querySelectorAll(LATER).length;
      const settled = all - (s.querySelectorAll(OPEN).length - s.querySelectorAll(LATER).length);
      s.querySelector('.count').textContent = settled + ' of ' + all;
      s.querySelector('.mini > i').style.width = (all ? (100 * settled) / all : 0) + '%';
      s.classList.toggle('settled', all > 0 && settled === all);
      const top = s.querySelectorAll('.section-body > ul > li');
      s.classList.toggle('gone', top.length > 0 && [...top].every((li) => li.classList.contains('gone')));
    }
    for (const [li, seg] of segments) {
      seg.className = li.classList.contains('problem') ? 'problem'
        : li.classList.contains('done') ? 'done'
        : li.classList.contains('skipped') ? 'skipped'
        : li.dataset.agent === 'after_release' ? 'after-release'
        : ['covered', 'needs_human', 'blocked'].includes(li.dataset.agent) ? 'covered' : '';
    }
    // An unticked after-release check can't be done yet, so it isn't "to go".
    const later = items.filter((li) => li.matches(LATER)).length;
    const open = items.length - done - problems - skipped - later;
    const tally = [[done, 'done'], [problems, 'problems'], [skipped, 'skipped']];
    if (later) tally.push([later, 'after release']);
    tally.push([open, 'to go']);
    document.getElementById('summary').innerHTML = tally
      .map(([n, what]) => '<span><b>' + n + '</b> ' + what + '</span>').join('');
    // A filter that is on says how many tests it hides, so hidden work is never a surprise.
    for (const kind of ['done', 'skipped']) {
      const n = hiding[kind] ? items.filter((li) => li.classList.contains(kind) && li.classList.contains('gone')).length : 0;
      const badge = hideButtons[kind].querySelector('.hidden-count');
      badge.textContent = hiding[kind] ? String(n) : '';
      badge.title = hiding[kind] ? n + ' hidden' : '';
    }
  }

  for (const li of items) {
    const id = li.dataset.id;
    const box = li.querySelector(':scope > .row input');
    const note = li.querySelector(':scope > textarea');
    const toggle = li.querySelector(':scope > .row .note-toggle');
    const skip = li.querySelector(':scope > .row .skip-toggle');
    const problem = li.querySelector(':scope > .row .problem-toggle');
    // The agent's pass ticks the box and its skip marks it skipped, until
    // you change it yourself.
    // "seeded" marks a state the page filled in, not the person: the report
    // credits only what the person set themselves.
    if (!state[id] && li.dataset.agent === 'pass') state[id] = { done: true, seeded: true };
    if (!state[id] && li.dataset.startDone) state[id] = { done: true, seeded: true };
    if (!state[id] && li.dataset.agent === 'skip') state[id] = { skipped: true, seeded: true };
    // The agent's fail starts as a problem, for the person to confirm or clear.
    if (!state[id] && li.dataset.agent === 'fail') state[id] = { problem: true, seeded: true };
    const saved = state[id] || {};
    box.checked = !!saved.done;
    note.value = saved.note || '';
    note.hidden = !note.value;
    toggle.classList.toggle('has-note', !!note.value);
    // Done, problem and skipped are one choice: setting one clears the others.
    const mark = (kind, on) => {
      state[id] = { ...state[id], done: false, skipped: false, problem: false, seeded: false, [kind]: on };
      box.checked = !!state[id].done;
      save(); refresh();
    };
    // Steps follow the test: ticking it follows them all, unticking it clears them.
    const stepEls = [...li.querySelectorAll(':scope > ol.how > li')];
    const allSteps = stepEls.map((_, n) => n);
    // A test ticked before its steps were (the agent's pass, an older save) shows them all followed.
    if (stepEls.length && (state[id] || {}).done && !(state[id] || {}).steps) state[id] = { ...state[id], steps: allSteps };
    box.addEventListener('change', () => {
      if (stepEls.length) state[id] = { ...state[id], steps: box.checked ? allSteps : [] };
      mark('done', box.checked);
    });
    skip.addEventListener('click', () => mark('skipped', !(state[id] || {}).skipped));
    problem.addEventListener('click', () => {
      const on = !(state[id] || {}).problem;
      mark('problem', on);
      // A problem needs saying what went wrong, so the note opens for it.
      if (on) { note.hidden = false; note.focus(); }
    });
    toggle.addEventListener('click', () => { note.hidden = !note.hidden; if (!note.hidden) note.focus(); });
    // A click on a step marks it followed. The test is ticked exactly when every step is,
    // unless it is skipped or has a problem: those stay as they are.
    stepEls.forEach((el, n) => el.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const on = new Set((state[id] || {}).steps || []);
      if (on.has(n)) on.delete(n); else on.add(n);
      state[id] = { ...state[id], steps: [...on].sort((a, b) => a - b) };
      const st = state[id];
      const all = on.size === stepEls.length;
      if (!st.skipped && !st.problem && all !== !!st.done) mark('done', all);
      else { save(); refresh(); }
    }));
    note.addEventListener('input', () => {
      state[id] = { ...state[id], note: note.value };
      toggle.classList.toggle('has-note', !!note.value);
      save();
    });
  }

  // Promotion ticks are saved like the rest, under keys no test has.
  for (const li of document.querySelectorAll('li[data-promote]')) {
    const id = 'promote:' + li.dataset.promote;
    const box = li.querySelector('input');
    box.checked = !!(state[id] || {}).done;
    li.classList.toggle('done', box.checked);
    box.addEventListener('change', () => {
      state[id] = { done: box.checked };
      li.classList.toggle('done', box.checked);
      save();
    });
  }

  // Uncovered entries the person asks for: no part of the progress counts.
  const covers = [...document.querySelectorAll('li[data-cover]')];
  const wanted = () => covers.filter((li) => (state[li.dataset.cover] || {}).done);
  const showCoverCount = () => {
    const n = wanted().length;
    document.querySelector('.cover-count').textContent = n ? n + ' to cover' : '';
  };
  for (const li of covers) {
    const id = li.dataset.cover;
    const btn = li.querySelector('.cover-toggle');
    const note = li.querySelector('.cover-note');
    const show = () => {
      const on = !!(state[id] || {}).done;
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? 'Will cover' : 'Cover this';
      note.hidden = !on;
    };
    note.value = (state[id] || {}).note || '';
    show();
    // Turned off, the note is kept for when it is turned on again.
    btn.addEventListener('click', () => {
      state[id] = { ...state[id], done: !(state[id] || {}).done };
      show();
      showCoverCount();
      save();
    });
    note.addEventListener('input', () => {
      state[id] = { ...state[id], note: note.value };
      save();
    });
  }
  if (covers.length) showCoverCount();
  if (wanted().length) covers[0].closest('details').open = true;

  for (const kind of ['done', 'skipped']) {
    const btn = hideButtons[kind];
    const store = kind === 'done' ? ':hideDone' : ':hideSkipped';
    btn.setAttribute('aria-pressed', String(hiding[kind]));
    btn.addEventListener('click', () => {
      hiding[kind] = !hiding[kind];
      btn.setAttribute('aria-pressed', String(hiding[kind]));
      localStorage.setItem(KEY + store, hiding[kind] ? '1' : '0');
      refresh();
    });
  }

  document.getElementById('reset').addEventListener('click', () => {
    if (!confirm('Clear every tick and note?')) return;
    localStorage.removeItem(KEY);
    localStorage.removeItem(UNSAVED);
    if (SERVED) {
      for (const k of Object.keys(state)) delete state[k];
      clearTimeout(pending);
      push().then(() => location.reload());
    } else {
      location.reload();
    }
  });

  document.getElementById('copy').addEventListener('click', async () => {
    const lines = ['## ' + document.title, ''];
    const problems = items.filter((li) => (state[li.dataset.id] || {}).problem);
    if (problems.length) {
      lines.push('### Problems');
      for (const li of problems) {
        lines.push('- ' + li.dataset.text);
        const n = (state[li.dataset.id] || {}).note;
        if (n) lines.push('  > ' + n.replace(/\\n/g, ' '));
      }
      lines.push('');
    }
    for (const s of sectionsEl) {
      lines.push('### ' + s.dataset.heading);
      for (const li of s.querySelectorAll('li[data-id]')) {
        const depth = Number(li.dataset.depth);
        const st = state[li.dataset.id] || {};
        lines.push('  '.repeat(depth) + '- [' + (st.done ? 'x' : ' ') + '] ' + li.dataset.text + (st.skipped ? ' (skipped)' : st.problem ? ' (problem)' : ''));
        if (li.dataset.agent) lines.push('  '.repeat(depth + 1) + '> ' + AGENT + ' (' + li.dataset.agent + '): ' + li.dataset.agentNote);
        if (li.dataset.agentGif) lines.push('  '.repeat(depth + 1) + '> Recording: ' + li.dataset.agentGif);
        if (li.dataset.agentVideo) lines.push('  '.repeat(depth + 1) + '> Video: ' + li.dataset.agentVideo);
        if (st.note) lines.push('  '.repeat(depth + 1) + '> ' + st.note.replace(/\\n/g, ' '));
      }
      lines.push('');
    }
    if (wanted().length) {
      lines.push('### Requested, not covered yet');
      for (const li of wanted()) {
        lines.push('- ' + li.dataset.text);
        const n = (state[li.dataset.cover] || {}).note;
        if (n) lines.push('  > ' + n.replace(/\\n/g, ' '));
      }
      lines.push('');
    }
    await navigator.clipboard.writeText(lines.join('\\n'));
    const b = document.getElementById('copy');
    b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy results'; }, 1500);
  });

  document.addEventListener('click', async (e) => {
    const c = e.target.closest('.copy-cmd');
    if (c) {
      await navigator.clipboard.writeText(document.getElementById('restart-cmd').textContent);
      c.textContent = 'Copied'; setTimeout(() => { c.textContent = 'copy'; }, 1500);
      return;
    }
    const b = e.target.closest('.copy-media');
    if (!b) return;
    const r = await fetch(b.dataset.src, { method: 'POST' }).catch(() => null);
    b.textContent = r && r.ok ? 'Copied: paste it' : r && r.status === 501 ? 'Copy works on macOS only' : 'Copy failed';
    setTimeout(() => (b.textContent = 'copy'), 3000);
  });

  // The current test: where the keys act. j and k move it; a click or focus inside a test sets it.
  let current = null;
  const setCurrent = (li, scroll) => {
    if (current === li) return;
    if (current) current.classList.remove('current');
    current = li;
    if (!li) return;
    li.classList.add('current');
    if (scroll) { fitScrollPadding(); li.scrollIntoView({ block: 'nearest' }); }
  };
  // Tests on screen: not hidden by a filter and not inside a folded section or test.
  const visible = () => items.filter((li) => li.offsetParent !== null);
  // On screen: below the sticky header and above the dock.
  const headerEl = document.querySelector('header');
  const dockEl = document.querySelector('.dock');
  const onScreen = (li) => {
    if (li.offsetParent === null) return false;
    const r = li.querySelector(':scope > .row').getBoundingClientRect();
    const top = getComputedStyle(headerEl).position === 'sticky' ? headerEl.getBoundingClientRect().bottom : 0;
    const bottom = dockEl ? dockEl.getBoundingClientRect().top : innerHeight;
    return r.top >= top - 1 && r.bottom <= bottom + 1;
  };
  // Scrolling to a test keeps it clear of the sticky header and the dock, whatever their height.
  const fitScrollPadding = () => {
    const sticky = getComputedStyle(headerEl).position === 'sticky';
    document.documentElement.style.scrollPaddingTop = (sticky ? headerEl.offsetHeight + 12 : 0) + 'px';
    document.documentElement.style.scrollPaddingBottom = (dockEl ? innerHeight - dockEl.getBoundingClientRect().top + 12 : 0) + 'px';
  };
  fitScrollPadding();
  addEventListener('resize', fitScrollPadding);
  // The header grows after load (the tally, a wrapped title), so follow its size, not only the window's.
  if (window.ResizeObserver) new ResizeObserver(fitScrollPadding).observe(headerEl);
  const step = (dir) => {
    const vis = visible();
    if (!vis.length) return;
    // Scrolled away from the current test: start from what is on screen.
    if (!current || !onScreen(current)) {
      const seen = vis.filter(onScreen);
      if (seen.length) { setCurrent(dir > 0 ? seen[0] : seen[seen.length - 1], true); return; }
    }
    const at = current ? items.indexOf(current) : (dir > 0 ? -1 : items.length);
    const next = dir > 0
      ? vis.find((li) => items.indexOf(li) > at) || vis[vis.length - 1]
      : [...vis].reverse().find((li) => items.indexOf(li) < at) || vis[0];
    setCurrent(next, true);
  };
  for (const kind of ['pointerdown', 'focusin']) {
    document.addEventListener(kind, (e) => {
      const t = e.target.closest ? e.target : e.target.parentElement;
      const li = t && t.closest('li[data-id]');
      if (li) setCurrent(li);
      // A click beside the tests lets go of the current one; the header and the dock keep it.
      else if (kind === 'pointerdown' && t && !t.closest('header, .dock')) setCurrent(null);
    });
  }
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      const f = document.getElementById('finish');
      if (f && !f.disabled) { e.preventDefault(); f.click(); }
      return;
    }
    // Typing in a note: the keys are text. Escape leaves the note.
    if (t.matches('textarea, input:not([type=checkbox]), [contenteditable]')) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // A key acts only on a test in view. Otherwise it first takes the test on screen, and does nothing else.
    const ready = () => {
      if (current && onScreen(current)) return true;
      const seen = visible().filter(onScreen);
      if (seen.length) setCurrent(seen[0], true);
      return false;
    };
    const act = (sel) => {
      if (!ready()) return;
      const li = current;
      const b = li.querySelector(':scope > .row ' + sel);
      if (b) b.click();
      // A filter hid it: the next test after it takes over, else the one before.
      if (li.offsetParent === null) {
        const vis = visible();
        const at = items.indexOf(li);
        const next = vis.find((x) => items.indexOf(x) > at) || [...vis].reverse().find((x) => items.indexOf(x) < at);
        setCurrent(next || null, true);
      }
    };
    const keys = {
      j: () => step(1),
      k: () => step(-1),
      x: () => act('input'),
      '!': () => act('.problem-toggle'),
      s: () => act('.skip-toggle'),
      n: () => act('.note-toggle'),
      e: () => { if (!ready()) return; const d = current.querySelector(':scope > .agent details'); if (d) d.open = !d.open; },
      f: () => {
        // The current test's section folded shut: f opens it again, so f toggles.
        const shut = current && current.closest('section.folded');
        if (shut) { shut.querySelector(':scope > .section-head').click(); fitScrollPadding(); current.scrollIntoView({ block: 'nearest' }); return; }
        if (!ready()) return;
        current.closest('section').querySelector(':scope > .section-head').click();
      },
      h: () => hideButtons.done.click(),
      c: () => document.getElementById('copy').click(),
      t: () => {
        // Flip from what shows now. Landing back on the system's theme drops the pick, so the page follows the system again.
        const root = document.documentElement;
        const sysDark = matchMedia('(prefers-color-scheme: dark)').matches;
        const dark = root.dataset.theme ? root.dataset.theme === 'dark' : sysDark;
        const next = dark ? 'light' : 'dark';
        const pick = (next === 'dark') === sysDark ? null : next;
        if (pick) root.dataset.theme = pick; else delete root.dataset.theme;
        // Served, the server keeps it for every checklist; a saved page keeps it in this browser.
        if (SERVED) {
          fetch('/theme', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-vibe-sanity-key': SERVER_KEY }, body: JSON.stringify({ theme: pick }) }).catch(() => {});
        } else if (pick) localStorage.setItem('vibe-sanity:theme', pick);
        else localStorage.removeItem('vibe-sanity:theme');
      },
      Escape: () => setCurrent(null),
    };
    const fn = keys[e.key];
    if (!fn) return;
    e.preventDefault();
    fn();
  });

  if (SERVED) {
    // The agent's own ticks and problems are saved too, so the results file is whole from the start.
    save();
    document.getElementById('finish').addEventListener('click', async () => {
      clearTimeout(pending);
      await push();
      const r = await fetch('/finish', { method: 'POST' }).catch(() => null);
      const b = document.getElementById('finish');
      b.disabled = true;
      b.textContent = r && r.ok ? 'Sent to ' + AGENT + '. You can close this tab.' : 'The server has stopped';
    });
  }

  refresh();
})();
</script>
</body>
</html>
`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function inline(s: string): string {
  // Code spans first, so markdown characters inside them stay literal.
  return s.split(/(`[^`]+`)/).map((part) => {
    if (/^`[^`]+`$/.test(part)) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    return escapeHtml(part)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(
        /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener">$1</a>',
      );
  }).join("");
}


/** Every recording the results name, in a fixed order: the server's media index. */
export function mediaPaths(list: Checklist): string[] {
  const out: string[] = [];
  for (const item of allItems(list)) {
    for (const p of [item.agent?.gif, item.agent?.video]) if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** The served path of a recording; the name on the end is only for whoever reads the URL. */
export function mediaRoute(paths: string[], path: string): string {
  const i = paths.indexOf(path);
  return i < 0 ? fileUrl(path) : `/media/${i}/${encodeURIComponent(path.split("/").pop() ?? "")}`;
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
    "checklist";
}

