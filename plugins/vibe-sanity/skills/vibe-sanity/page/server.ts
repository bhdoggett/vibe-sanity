/**
 * The local server behind `serve`: the page, its saved state, the
 * recordings it names, and the Done button. Used for both a run folder and a
 * plain markdown checklist; what gets written on each save is the caller's.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { dirname, extname, join } from "node:path";
import { type Checklist, keyId, mediaPaths, mediaRoute, type PageState, parsePageState, renderHtml } from "./checklist.ts";
import { requestAllowed } from "./guard.ts";
import { dataRoot } from "./history.ts";

export type Theme = "dark" | "light";

/** The theme picked with the t key, kept for every served checklist; null follows the system. */
export function readTheme(file: string): Theme | null {
  try {
    const t = JSON.parse(readFileSync(file, "utf8"))?.theme;
    return t === "dark" || t === "light" ? t : null;
  } catch {
    return null;
  }
}

function writeTheme(file: string, theme: Theme | null): void {
  let prefs: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) prefs = raw;
  } catch {
    // None yet, or unreadable: start again.
  }
  if (theme) prefs.theme = theme;
  else delete prefs.theme;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(prefs, null, 2) + "\n");
}

/** A shell word: as is when it is plain, else single-quoted. */
export function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

/** The command line that runs this CLI's serve again for a target. */
export function restartCommand(target: string, extra: string[] = []): string {
  return ["node", process.argv[1] ?? "cli.ts", "serve", target, ...extra].map(shellWord).join(" ");
}

export function openInBrowser(target: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [target], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

const MEDIA_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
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

export interface ServeOptions {
  list: Checklist;
  /** Reads the checklist again for each page load; null keeps the one it has. */
  reload?: () => Checklist | null;
  agent: string;
  /** The person's earlier state, so a restart keeps their work. */
  initial: PageState;
  /** Called on every change, and once more at the end with finished set. */
  save: (state: PageState, finished: boolean) => Promise<void>;
  /**
   * Whether what this server serves no longer exists (its run folder was
   * removed or replaced). Asked before every answer and every save; once true,
   * the server stops and saves nothing more.
   */
  gone?: () => boolean;
  /** A fixed port. Without one, the checklist's preferred port, or any free one when that is taken. */
  port?: number;
  open?: boolean;
  /** How long the server waits with no request before it stops. Default 12 hours. */
  timeoutHours?: number;
  /** The same in milliseconds, for tests; wins over timeoutHours. */
  timeoutMs?: number;
  /** Printed once the server is listening, after the URL. */
  banner?: string[];
  /** The command that serves this checklist again, shown on the page once the server stops. */
  restart?: string;
  /** Called with the URL once the server is listening. */
  onListen?: (url: string) => void;
  /** Where the picked theme is kept. Default: prefs.json in the data folder, shared by every served checklist. */
  prefsFile?: string;
}

/**
 * The port a checklist tries first: the same on every restart, so the page's
 * origin (and its browser storage) stays the same. Derived from the run
 * folder's absolute path, so two repos or worktrees with the same run name
 * get different ports.
 */
export function preferredPort(key: string): number {
  // FNV-1a, 32 bits.
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 20000 + (hash % 20000);
}

/**
 * Whether something answers on 127.0.0.1:port. On macOS a server bound to
 * 0.0.0.0 doesn't stop another from binding 127.0.0.1 on the same port, which
 * would then take that server's local traffic; so ask first.
 */
function portAnswers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(1000, () => { socket.destroy(); done(false); });
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("error", () => done(false));
  });
}

/** Listens on `port`, or on any free port when `fallback` is set and that one is taken. */
async function listen(server: Server, port: number, fallback: boolean): Promise<void> {
  if (fallback && await portAnswers(port)) port = 0;
  return new Promise((ready, fail) => {
    const onError = (e: NodeJS.ErrnoException) => {
      if (!fallback || e.code !== "EADDRINUSE") return fail(e);
      server.listen(0, "127.0.0.1", ready);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      ready();
    });
  });
}

export type ServeEnd = "done" | "timeout" | "gone";

/**
 * Serves until Done, until no request has come for the timeout, or until what
 * it serves is gone; resolves with how it ended and the final state. The page's heartbeat (`/ping`) does
 * not count as a request, so an open tab alone does not keep it running.
 */
export async function servePage(opts: ServeOptions): Promise<{ how: ServeEnd; state: PageState }> {
  // A page from http:// may not load file:// images, so the server hands out
  // the recordings itself, and only the ones the checklist names.
  let recordings: string[] = [];
  let html = "";
  let list = opts.list;
  const prefsFile = opts.prefsFile ?? join(dataRoot(), "prefs.json");
  // The theme goes into the page itself, so it shows from the first paint.
  let theme = readTheme(prefsFile);
  const build = (next: Checklist) => {
    list = next;
    recordings = mediaPaths(list);
    html = renderHtml(list, { served: true, agent: opts.agent, restart: opts.restart, theme, media: (p) => mediaRoute(recordings, p) });
  };
  build(opts.list);
  let state = opts.initial;

  let finish!: (how: ServeEnd) => void;
  const ended = new Promise<ServeEnd>((done) => (finish = done));
  const timeoutMs = opts.timeoutMs ?? (opts.timeoutHours ?? 12) * 3_600_000;
  let expiresAt = 0;
  let timer: NodeJS.Timeout | undefined;
  const active = () => {
    clearTimeout(timer);
    expiresAt = Date.now() + timeoutMs;
    timer = setTimeout(() => finish("timeout"), timeoutMs);
  };
  active();

  const fixed = opts.port !== undefined && Number.isFinite(opts.port);
  const home = opts.list.home ?? opts.list.key;
  const preferred = fixed ? opts.port! : home ? preferredPort(home) : 0;
  let port = preferred;
  // Which checklist this server serves, so a page from another one can tell.
  const id = keyId(opts.list.key ?? opts.list.title);
  const server = createServer(async (req, res) => {
    // Only the page itself may talk to this server; see guard.ts.
    if (!requestAllowed({ method: req.method ?? "", host: req.headers.host, origin: req.headers.origin, port })) {
      return void res.writeHead(403).end("forbidden");
    }
    // 409, as for another checklist's server: the page says the server has stopped and keeps its ticks.
    const stopIfGone = (): boolean => {
      if (!opts.gone?.()) return false;
      res.writeHead(409).end("what this server served is gone");
      finish("gone");
      return true;
    };
    if (stopIfGone()) return;
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && path === "/ping") {
      return void res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ expires_at: new Date(expiresAt).toISOString(), key: id }));
    }
    active();
    if (req.method === "GET" && path === "/") {
      const fresh = opts.reload?.();
      // Another checklist's page may have picked a theme since.
      const picked = readTheme(prefsFile);
      if (fresh || picked !== theme) {
        theme = picked;
        build(fresh ?? list);
      }
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    }
    if (path === "/state" && req.method === "GET") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state));
    }
    if (path === "/state" && req.method === "PUT") {
      // A page of another checklist (an old tab on this port) must not save here.
      const sent = req.headers["x-vibe-sanity-key"];
      if (sent !== undefined && sent !== id) return void res.writeHead(409).end("this server serves another checklist");
      const next = parsePageState(await readBody(req));
      if (!next) return void res.writeHead(400).end("bad state");
      // Again: it may have gone while the body came in.
      if (stopIfGone()) return;
      state = next;
      await opts.save(state, false);
      return void res.writeHead(204).end();
    }
    if (path === "/theme" && req.method === "PUT") {
      const sent = req.headers["x-vibe-sanity-key"];
      if (sent !== undefined && sent !== id) return void res.writeHead(409).end("this server serves another checklist");
      const t = (await readBody(req) as { theme?: unknown } | null)?.theme;
      if (t !== null && t !== "dark" && t !== "light") return void res.writeHead(400).end("bad theme");
      writeTheme(prefsFile, t);
      theme = t;
      build(list);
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

  // Never take over another process's port: when the preferred one is taken, any free one.
  await listen(server, port, !fixed && port !== 0);
  const address = server.address();
  if (typeof address === "object" && address) port = address.port;
  const url = `http://127.0.0.1:${port}/`;
  if (!opts.gone?.()) await opts.save(state, false);
  opts.onListen?.(url);
  console.log(`Serving ${opts.list.title} at ${url}`);
  if (!fixed && preferred !== 0 && port !== preferred) {
    console.error(`Note: port ${preferred} is in use; serving on ${port}. A page still open on port ${preferred} can't save to this server: open the URL above.`);
  }
  for (const line of opts.banner ?? []) console.log(line);
  if (opts.open !== false) openInBrowser(url);

  let how = await ended;
  clearTimeout(timer);
  if (opts.gone?.()) how = "gone";
  if (how !== "gone") await opts.save(state, how === "done");
  server.close();
  server.closeAllConnections();
  return { how, state };
}
