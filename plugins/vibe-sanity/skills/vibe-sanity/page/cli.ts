#!/usr/bin/env node
// vibe-sanity's command line. Every command is plain Node (22.18 or later).
//
// A run folder (.vibe-sanity/runs/<branch>-<sha>/) holds one verification run:
//
//   node cli.ts init     [--title <text>] [--repo <dir>]          make the run folder, print its path
//   node cli.ts init     --since <ref> [--title <text>]           a release run from the saved runs of PRs merged since <ref>
//   node cli.ts init     --master [<path>] [--repo <name>=<dir>]... [--since <ref>]   add the master checklist's items
//   node cli.ts validate <run>                                    list every problem with run.json
//   node cli.ts set      <run> <item-id> <status> [--note <text>] set a status; refused without the evidence it needs
//   node cli.ts add      <run> --section <heading> --id <id> --text <text> [--surface ui|api|cli|other]
//                             [--origin found-while-verifying|found-in-review]   an item found along the way
//   node cli.ts run      <run> [--item <id>] [--kind command|test] [--summary <text>] -- <command...>
//                                                                 run a command, keep its output as evidence
//   node cli.ts attach   <run> --item <id> --kind <kind> --summary <text> (--path <file> | --text <text>)
//                             [--origin verifier|reviewer|runner|implementer]
//                             kinds: http, recording (.gif .mp4 .webm), screenshot (.png .jpg .webp), log, code, test
//   node cli.ts import   <run> <results.json>                     bring in the runner's results
//   node cli.ts serve    <run> [--port <n>] [--no-open] [--timeout-hours 12]
//                             stops after --timeout-hours with no activity on the page; one server per run
//   node cli.ts report   <run>                                    write and print report.md
//   node cli.ts render   <run> [--output <html>]
//   node cli.ts history  save <run>                               copy a run into this repo's saved history
//   node cli.ts history  list                                     the saved runs for this repo
//   node cli.ts clean    [--days 30] [--keep 20] [--gone] [--dry-run]  delete run folders and saved runs not used for --days;
//                             keeps each branch's newest run, runs being served, the newest --keep saved runs,
//                             and saved runs a release run uses or the next release may need;
//                             --gone also takes saved runs whose commits git has dropped
//   node cli.ts master   init|review|find|link|add|remove|list|render|validate|refresh|promote   the master checklist for the whole app
//                             init --app <name> [--repo <name>=<dir>]... [--output <path>]   start the first list's draft
//                             review <draft> [--port <n>] [--no-open] [--timeout-hours 12]   the person prunes it; Done saves
//                             find [--master <path>]; link [<path>] [--checkout]; remove <id>; list; validate
//                             add --area <heading> --id <id> --text <text> [--surface ..] [--risk high|medium|low]
//                                 [--repo <name>] [--uses a,b] [--paths a,b] [--steps <text>]... [--why <text>]
//                             render [--output <md>] | render --html [--output <html>] [--no-open]; every subcommand but init, review, link and refresh takes --master <path>
//                             promote <run>                               add the candidates ticked on the page
//                             refresh <run> [--repo <name>=<dir>]...   record the other repos' commits again; clear what moved
//   node cli.ts share    <run> [--pr <number>] [--dry-run] [--upload-evidence]
//
// serve, render, report and share validate the whole run.json first and
// refuse an invalid one. A plain markdown checklist still works too:
//
//   node cli.ts serve  <checklist.md> [--results <json>] [--port <n>] [--agent <name>] [--no-open]
//   node cli.ts render <checklist.md> [--results <json>] [--output <html>] [--agent <name>] [--no-open]

import { readFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  applyResults,
  type Checklist,
  countItems,
  parseChecklist,
  parsePageState,
  parseResults,
  renderHtml,
  resolvePath,
  summarize,
  summaryMarkdown,
} from "./checklist.ts";
import {
  cmdAdd,
  cmdAttach,
  cmdImport,
  cmdInit,
  cmdRenderRun,
  cmdHistory,
  cmdReport,
  cmdRun,
  cmdServeRun,
  cmdSet,
  cmdValidate,
  isRunPath,
  parseArgs,
} from "./commands.ts";
import { cmdClean } from "./clean.ts";
import { cmdMaster } from "./master-commands.ts";
import { cmdShare } from "./share.ts";
import { gitStateOrNone, pageContext } from "./git.ts";
import { openPrNumber } from "./prhost.ts";
import { openInBrowser, restartCommand, servePage } from "./server.ts";

const VALUED = ["results", "port", "agent", "output", "timeout-hours", "title", "repo", "note", "item", "kind", "summary", "path", "text", "origin", "pr", "id", "section", "surface", "since", "days", "keep", "app", "area", "uses", "paths", "steps", "risk", "why"];
const OPTIONAL = ["master"];

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest, VALUED, OPTIONAL);
/** The comment at the top of this file is the help text. */
const usage = () => {
  const own = readFileSync(new URL(import.meta.url), "utf8").split("\n");
  const help = own.slice(1, own.findIndex((l, i) => i > 0 && !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, ""));
  console.error(help.join("\n"));
  return 2;
};
// Who ran the tests, for the badges and the Done button. Claude Code marks
// its shell with CLAUDECODE; any other agent should pass --agent.
const agent = (typeof args.flags.agent === "string" && args.flags.agent) || (process.env.CLAUDECODE ? "Claude" : "Agent");

/** A markdown checklist with the agent's results attached. */
async function loadChecklist(source: string): Promise<Checklist> {
  const list = parseChecklist(await readFile(source, "utf8"));
  // The file's path, for both the port and the browser copy: editors that
  // save by replacing the file change its times, which would drop the copy.
  list.home = resolve(source);
  list.key = list.home;
  const resultsArg = args.flags.results;
  if (typeof resultsArg === "string") {
    const resultsFile = resolve(resultsArg);
    const entries = parseResults(JSON.parse(await readFile(resultsFile, "utf8")));
    for (const r of entries) {
      for (const key of ["gif", "video"] as const) {
        const path = r[key];
        if (!path) continue;
        r[key] = resolvePath(path, dirname(resultsFile), homedir());
        // A missing recording fails the render instead of leaving a dead link.
        await stat(r[key]!);
      }
    }
    applyResults(list, entries);
  }
  if (!list.sections.some((s) => countItems(s.items))) {
    throw new Error(`No checklist items found in ${source}; tests must be "- " bullets`);
  }
  // The repo the checklist sits in, else the one the command runs from (a checklist in /tmp).
  const beside = gitStateOrNone(dirname(resolve(source)));
  const g = beside.commit === "0000000" ? gitStateOrNone(process.cwd()) : beside;
  list.meta = pageContext(g, g.commit === "0000000" ? null : await openPrNumber(g.root, g.branch));
  return list;
}

async function renderMarkdown(source: string): Promise<number> {
  const list = await loadChecklist(source);
  // Beside the checklist by default: ~/Downloads may not exist (a fresh
  // account, a container, Linux without a desktop).
  const output = resolve(typeof args.flags.output === "string" ? args.flags.output : source.replace(/\.md$/i, "") + ".html");
  await writeFile(output, renderHtml(list, { agent }));
  console.log(`Wrote ${output}`);
  if (!args.flags["no-open"]) openInBrowser(output);
  return 0;
}

/** serve for a markdown checklist: results go to <checklist>.results.json and .md beside it. */
async function serveMarkdown(source: string): Promise<number> {
  const list = await loadChecklist(source);
  const base = source.replace(/\.md$/i, "");
  const resultsPath = `${base}.results.json`;
  const markdownPath = `${base}.results.md`;
  // Earlier results for the same checklist carry on, so a restart keeps the person's work.
  const saved = await readFile(resultsPath, "utf8").then(JSON.parse).catch(() => null);
  const { how, state } = await servePage({
    list,
    agent,
    initial: parsePageState(saved?.state) ?? {},
    port: typeof args.flags.port === "string" ? Number(args.flags.port) : undefined,
    open: !args.flags["no-open"],
    timeoutHours: Number(args.flags["timeout-hours"] ?? 12),
    banner: [`Results: ${markdownPath}`],
    restart: restartCommand(resolve(source), ["--agent", agent]),
    save: async (state, finished) => {
      const sum = summarize(list, state, agent);
      await writeFile(resultsPath, JSON.stringify({ ...sum, finished, updatedAt: new Date().toISOString(), state }, null, 2));
      await writeFile(markdownPath, summaryMarkdown(sum));
    },
  });
  const c = summarize(list, state, agent).counts;
  console.log(
    `${how === "done" ? "Done" : "Timed out"}: ${c.done} done, ${c.problem} problems, ${c.skipped} skipped, ${c.open} open. Results: ${markdownPath}`,
  );
  return 0;
}

async function main(): Promise<number> {
  const target = args.positional[0];
  switch (command) {
    case "init": return await cmdInit(args);
    case "validate": return cmdValidate(args);
    case "set": return cmdSet(args);
    case "add": return cmdAdd(args);
    case "run": return cmdRun(args);
    case "attach": return cmdAttach(args);
    case "import": return cmdImport(args);
    case "report": return cmdReport(args);
    case "history": return cmdHistory(args);
    case "clean": return cmdClean(args);
    case "master": return await cmdMaster(args, agent);
    case "share": return cmdShare(args);
    case "serve":
      if (!target) return usage();
      return isRunPath(target) ? cmdServeRun(args, agent) : serveMarkdown(resolve(target));
    case "render":
      if (!target) return usage();
      return isRunPath(target) ? cmdRenderRun(args, agent) : renderMarkdown(resolve(target));
    default:
      return usage();
  }
}

main().then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
