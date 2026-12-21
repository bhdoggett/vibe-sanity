#!/usr/bin/env node
// Renders or serves a markdown test checklist as a clickable page.
//
//   node cli.ts serve  <checklist.md> [--results <json>] [--port 0] [--agent <name>] [--no-open] [--timeout-hours 12]
//   node cli.ts render <checklist.md> [--results <json>] [--output <html>] [--agent <name>] [--no-open]
//
// serve saves every tick, problem and note to <checklist>.results.json and
// .results.md beside the checklist, and exits when the person presses
// "Done — send to Claude" (or at the timeout), so a background run reports back.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import {
  applyResults,
  type Checklist,
  countItems,
  mediaPaths,
  mediaRoute,
  type PageState,
  parseChecklist,
  parsePageState,
  parseResults,
  renderHtml,
  resolvePath,
  summarize,
  summaryMarkdown,
} from "./checklist.ts";
import { requestAllowed } from "./guard.ts";

const USAGE = `usage:
  node cli.ts serve  <checklist.md> [--results <json>] [--port 0] [--agent <name>] [--no-open] [--timeout-hours 12]
  node cli.ts render <checklist.md> [--results <json>] [--output <html>] [--agent <name>] [--no-open]`;

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const [command, sourceArg] = argv;
if (!["serve", "render"].includes(command) || !sourceArg) {
  console.error(USAGE);
  process.exit(2);
}
const source = resolve(sourceArg);
const resultsArg = flag("results");
const open = !argv.includes("--no-open");
// Who ran the tests, for the badges and the Done button. Claude Code marks
// its shell with CLAUDECODE; any other agent should pass --agent.
const agent = flag("agent") ?? (process.env.CLAUDECODE ? "Claude" : "Agent");

/** The checklist with Claude's results attached. */
async function loadChecklist(): Promise<Checklist> {
  const list = parseChecklist(await readFile(source, "utf8"));
  if (resultsArg) {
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
  return list;
}

function openInBrowser(target: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [target], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

async function render(): Promise<void> {
  const list = await loadChecklist();
  // Beside the checklist by default: ~/Downloads may not exist (a fresh
  // account, a container, Linux without a desktop).
  const output = resolve(flag("output") ?? source.replace(/\.md$/i, "") + ".html");
  await writeFile(output, renderHtml(list, { agent }));
  console.log(`Wrote ${output}`);
  if (open) openInBrowser(output);
}

const MEDIA_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".png": "image/png",
};

/** A file, with Range support: Safari will not play a video without it. */
async function sendFile(req: IncomingMessage, res: ServerResponse, file: string): Promise<void> {
  const data = await readFile(file).catch(() => null);
  if (!data) return void res.writeHead(404).end("not found");
  const type = MEDIA_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range) {
    res.writeHead(200, { "content-type": type, "accept-ranges": "bytes" }).end(data);
    return;
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
  if (start > end || start >= data.length) {
    res.writeHead(416, { "content-range": `bytes */${data.length}` }).end();
    return;
  }
  res.writeHead(206, {
    "content-type": type,
    "accept-ranges": "bytes",
    "content-range": `bytes ${start}-${end}/${data.length}`,
  }).end(data.subarray(start, end + 1));
}

/**
 * Puts the file itself on the clipboard, as Finder's Copy does, so it pastes
 * into Slack or a PR comment as an upload. Only macOS can do this from a script.
 */
function copyFileToClipboard(file: string): boolean {
  if (process.platform !== "darwin") return false;
  const script = ["-e", "on run argv", "-e", "set the clipboard to ((item 1 of argv) as POSIX file)", "-e", "end run"];
  return spawnSync("osascript", [...script, file]).status === 0;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function serve(): Promise<void> {
  const list = await loadChecklist();
  // A page from http:// may not load file:// images, so the server hands out
  // the recordings itself, and only the ones the results name.
  const recordings = mediaPaths(list);
  const html = renderHtml(list, { served: true, agent, media: (p) => mediaRoute(recordings, p) });
  const base = source.replace(/\.md$/i, "");
  const resultsPath = `${base}.results.json`;
  const markdownPath = `${base}.results.md`;

  // Earlier results for the same checklist carry on, so a restart keeps the person's work.
  const saved = await readFile(resultsPath, "utf8").then(JSON.parse).catch(() => null);
  let state: PageState = parsePageState(saved?.state) ?? {};
  const write = async (finished: boolean) => {
    const sum = summarize(list, state, agent);
    const json = { ...sum, finished, updatedAt: new Date().toISOString(), state };
    await writeFile(resultsPath, JSON.stringify(json, null, 2));
    await writeFile(markdownPath, summaryMarkdown(sum));
    return sum;
  };

  let finish!: (how: "done" | "timeout") => void;
  const ended = new Promise<"done" | "timeout">((done) => (finish = done));
  const timeoutHours = Number(flag("timeout-hours") ?? 12);
  const timer = setTimeout(() => finish("timeout"), timeoutHours * 3_600_000);

  let port = Number(flag("port") ?? 0);
  const server = createServer(async (req, res) => {
    // Only the page itself may talk to this server; see guard.ts.
    if (!requestAllowed({ method: req.method ?? "", host: req.headers.host, origin: req.headers.origin, port })) {
      return void res.writeHead(403).end("forbidden");
    }
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && path === "/") {
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }
    if (path === "/state" && req.method === "GET") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state));
    }
    if (path === "/state" && req.method === "PUT") {
      const next = parsePageState(await readBody(req));
      if (!next) return void res.writeHead(400).end("bad state");
      state = next;
      await write(false);
      return void res.writeHead(204).end();
    }
    if (path === "/finish" && req.method === "POST") {
      finish("done");
      return void res.writeHead(204).end();
    }
    const m = path.match(/^\/media\/(\d+)\//);
    const file = m ? recordings[Number(m[1])] : undefined;
    if (file && req.method === "GET") return sendFile(req, res, file);
    if (file && req.method === "POST") {
      return void res.writeHead(copyFileToClipboard(file) ? 204 : 501).end();
    }
    res.writeHead(404).end("not found");
  });

  await new Promise<void>((ready) => server.listen(port, "127.0.0.1", ready));
  const address = server.address();
  if (typeof address === "object" && address) port = address.port;
  const url = `http://127.0.0.1:${port}/`;
  await write(false);
  console.log(`Serving ${list.title} at ${url}`);
  console.log(`Results: ${markdownPath}`);
  if (open) openInBrowser(url);

  const how = await ended;
  clearTimeout(timer);
  const sum = await write(how === "done");
  server.close();
  server.closeAllConnections();
  const c = sum.counts;
  console.log(
    `${how === "done" ? "Done" : "Timed out"}: ${c.done} done, ${c.problem} problems, ${c.skipped} skipped, ${c.open} open. Results: ${markdownPath}`,
  );
}

(command === "serve" ? serve() : render()).catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
