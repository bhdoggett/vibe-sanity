#!/usr/bin/env node
// Runs checklist tests against a running Tauri app (through
// tauri-plugin-mcp-bridge) or a web app (through Playwright), recording each
// test as a GIF and an MP4, and writes a results file the vibe-sanity page
// reads.
//
//   node run.mjs <spec.json> [--out <dir>] [--only <name>[,<name>]] [--port 9223] [--url <web app>] [--headed] [--no-lock]
//     [--display <screen name>|other] [--window-position <x,y>]
//
// A spec with "url" (or --url) drives a browser; without one, a Tauri app.
// The spec format is in README.md beside this file.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// ---------- arguments ----------
const args = process.argv.slice(2);
const VALUED = ["out", "only", "port", "results", "url", "display", "window-position"];
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const specPath = resolve(args.find((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1]?.slice(2))) ?? "");
if (!existsSync(specPath)) {
  console.error("usage: node run.mjs <spec.json> [--out <dir>] [--only a,b] [--port 9223] [--url <web app>] [--headed]");
  process.exit(2);
}
const spec = JSON.parse(readFileSync(specPath, "utf8"));
// A spec mistake should say what is wrong, not crash halfway through a run.
if (!Array.isArray(spec.tests) || spec.tests.length === 0) {
  console.error(`${specPath}: "tests" must be a non-empty array`);
  process.exit(2);
}
spec.tests.forEach((t, i) => {
  if (!t || typeof t.name !== "string" || !/^[\w.-]+$/.test(t.name)) {
    console.error(`${specPath}: tests[${i}] needs a "name" made of letters, digits, ".", "_" or "-" (it names the recording files)`);
    process.exit(2);
  }
  if (!Array.isArray(t.steps)) {
    console.error(`${specPath}: tests[${i}] ("${t.name}") needs a "steps" array`);
    process.exit(2);
  }
});

// Recordings need ffmpeg. Without it a run would pass with no recording, and
// a frontend pass without a recording is worth nothing, so stop before starting.
if (spawnSync("ffmpeg", ["-version"]).status !== 0) {
  console.error("ffmpeg is not installed or not on PATH. The runner needs it to encode recordings.\n" +
    "  macOS: brew install ffmpeg    Debian/Ubuntu: sudo apt install ffmpeg    Windows: winget install ffmpeg");
  process.exit(2);
}
const port = Number(flag("port", spec.port ?? 9223));
const webUrl = flag("url", spec.url);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = resolve(flag("out", join(homedir(), "test-recordings", `${spec.name ?? "run"}_${stamp}`)));
const only = flag("only")?.split(",");
const fps = spec.fps ?? 5;
mkdirSync(outDir, { recursive: true });

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the app: a driver per kind ----------
/**
 * The runner's packages install on first use, so a checklist with no app
 * tests never pays for them. They go in a cache folder, not next to this
 * file: an installed plugin's folder belongs to the agent's plugin manager,
 * and is replaced on every update. The folder is named after the lockfile,
 * so a changed lockfile installs afresh. VIBE_SANITY_CACHE moves it.
 */
const lock = readFileSync(join(here, "package-lock.json"));
const cacheRoot = process.env.VIBE_SANITY_CACHE ??
  join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vibe-sanity");
// A clone used for development keeps its node_modules where it is.
const deps = existsSync(join(here, "node_modules"))
  ? here
  : join(cacheRoot, `runner-${createHash("sha256").update(lock).digest("hex").slice(0, 12)}`);
function ensureDeps() {
  if (existsSync(join(deps, "node_modules"))) return;
  log(`first run: installing the runner's packages (npm ci) in ${deps}`);
  mkdirSync(deps, { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) copyFileSync(join(here, f), join(deps, f));
  const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: deps, stdio: "inherit" });
  if (r.status !== 0) {
    rmSync(join(deps, "node_modules"), { recursive: true, force: true });
    throw new Error(`npm ci failed in ${deps}`);
  }
}

/** Launches the browser, downloading it once if Playwright has not yet. */
async function launch(browserType, options) {
  try {
    return await browserType.launch(options);
  } catch (err) {
    if (!/Executable doesn't exist/.test(err.message)) throw err;
    log(`first run: downloading ${browserType.name()} for Playwright`);
    const cli = join(deps, "node_modules/playwright/cli.js");
    const r = spawnSync(process.execPath, [cli, "install", browserType.name()], { stdio: "inherit" });
    if (r.status !== 0) throw err;
    return browserType.launch(options);
  }
}

// Each gives the runner the same four things: run a script in a window and
// get its value, take a PNG of a window, list the windows, and stop. All the
// clicking, typing and marks are page script, so they are the same for both.

/** A Tauri app built with tauri-plugin-mcp-bridge, over its WebSocket. */
async function tauriDriver() {
  ensureDeps();
  const mod = (f) => import(join(deps, "node_modules/@hypothesi/tauri-mcp-server/dist/driver", f));
  const sm = await mod("session-manager.js");
  const wi = await mod("webview-interactions.js");
  const pc = await mod("plugin-commands.js");
  const started = await sm.manageDriverSession("start", undefined, port);
  return {
    started: String(started),
    async eval(script, label) {
      // Always named: left out, the bridge picks main but puts a warning about
      // the other windows in front of the value.
      const raw = String(await wi.executeJavaScript({ script, windowId: label }));
      // The value comes as JSON text, followed by a note naming the window it
      // ran in, and sometimes after a line of warning.
      const text = raw
        .replace(/\n*\[Executed in window: [^\]]*\]\s*$/, "")
        .replace(/^⚠️[^\n]*\n+/, "")
        .trim();
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    screenshot: (file, label) => wi.screenshot({ format: "png", filePath: file, windowId: label }),
    windows: async () => JSON.parse(await pc.listWindows()).windows.map((w) => ({ label: w.label, url: w.url ?? "" })),
    goto: (url, label) => wi.executeJavaScript({ script: `location.href = ${JSON.stringify(url)}`, windowId: label }),
    stop: async () => {},
  };
}

/**
 *  Where on screen the browser window opens, as "x,y" from the top left of the
 *  main display, or null to leave it to the browser. --display takes a
 *  screen's name (or part of it), or "other" for the first screen that is not
 *  the main one, so the run stays off the screen the person is working on.
 */
function windowPosition() {
  const given = flag("window-position", spec.windowPosition);
  if (given) {
    return String(given);
  }
  const display = flag("display", spec.display);
  if (!display) {
    return null;
  }
  // macOS measures screens from the bottom left of the main one; browsers
  // place windows from its top left.
  const jxa = `ObjC.import("AppKit");
    const s = $.NSScreen.screens, out = [];
    for (let i = 0; i < s.count; i++) {
      const sc = s.objectAtIndex(i), f = sc.frame;
      out.push({ name: ObjC.unwrap(sc.localizedName), x: f.origin.x, y: f.origin.y, h: f.size.height });
    }
    JSON.stringify(out);`;
  if (process.platform !== "darwin") {
    throw new Error(`--display works on macOS only; use --window-position x,y instead`);
  }
  const res = spawnSync("osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8" });
  const screens = res.status === 0 ? JSON.parse(res.stdout) : [];
  const main = screens[0];
  const target =
    display === "other"
      ? screens[1]
      : screens.find((sc) => sc.name.toLowerCase().includes(String(display).toLowerCase()));
  if (!main || !target) {
    throw new Error(`No display "${display}". Screens: ${screens.map((sc) => sc.name).join(", ") || "none found"}`);
  }
  return `${target.x},${main.h - (target.y + target.h)}`;
}

/**
 * Whether the app's window is on a person's screen: a Tauri app always, a
 * browser only when headed. Then the runner locks out their input while it
 * drives the window (see LOCK), with a corner to take over.
 */
let onScreen = true;

/** A web app in a browser Playwright starts. Tabs it opens are windows "page-2" and on. */
async function webDriver(url) {
  ensureDeps();
  const pw = await import(join(deps, "node_modules/playwright/index.mjs"));
  const browserType = pw[spec.browser ?? "chromium"] ?? pw.chromium;
  // A window placed on a screen has to be shown, so a position means headed.
  const position = windowPosition();
  const viewport = spec.viewport ?? { width: 1280, height: 800 };
  const headless = !(position || args.includes("--headed") || spec.headed);
  onScreen = !headless;
  const browser = await launch(browserType, {
    headless,
    // Only Chromium takes these switches.
    args: position && browserType === pw.chromium ? [`--window-position=${position}`, `--window-size=${viewport.width},${viewport.height + 100}`] : [],
  });
  if (position) {
    log(`browser window at ${position}`);
  }
  const context = await browser.newContext({ viewport, deviceScaleFactor: spec.scale ?? 1 });
  const pages = new Map();
  let n = 1;
  context.on("page", (page) => {
    const label = n === 1 ? "main" : `page-${n}`;
    n++;
    pages.set(label, page);
    page.on("close", () => pages.delete(label));
  });
  const first = await context.newPage();
  await first.goto(url, { waitUntil: "load" });
  const page = (label) => pages.get(label) ?? (() => { throw new Error(`no window ${label}`); })();
  return {
    started: `Browser (${browserType.name()}) at ${url}`,
    // As the bridge does: the value as JSON would carry it, undefined as null.
    eval: async (script, label) => {
      const v = await page(label).evaluate(script);
      return v === undefined ? null : v;
    },
    screenshot: (file, label) => page(label).screenshot({ path: file }),
    windows: async () => [...pages].map(([label, p]) => ({ label, url: p.url() })),
    goto: (to, label) => page(label).goto(new URL(to, page(label).url()).href, { waitUntil: "load" }),
    stop: () => browser.close(),
  };
}

const app = webUrl ? await webDriver(webUrl) : await tauriDriver();
const windowLabels = async () => (await app.windows()).map((w) => w.label);

// ---------- the webview ----------
let windowId = spec.window; // undefined means the main window
let knownWindows = ["main"];
const vars = {};
const js = (script) => app.eval(script, windowId ?? "main");

// A caption across the foot of the window and a dot where the pointer acts,
// so a recording says what each step is doing. pointer-events: none, so
// neither gets in the way of what is tested.
// WebKit pauses CSS animations in a window that is not on screen (behind
// another, or with the display asleep), which leaves a dialog frozen at the
// first frame of its grow-in. Runs are not watched live, so animations and
// transitions are cut to nothing unless the spec asks to keep them.
const STILL = spec.animations ? "" : `if (!document.getElementById('__agent_still')) { const st = document.createElement('style'); st.id = '__agent_still'; st.textContent = '*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; }'; document.head.appendChild(st); }`;
// The lock: while a test runs, the person's own input to the window is
// dropped, so a stray click or key can't spoil the test. The runner's clicks
// and keys are page script (isTrusted false); a person's are trusted, so only
// those are stopped. The window's own controls (close, minimise, move) belong
// to the OS and still work. A press on the "Take over" corner ends the run.
// --no-lock or "lock": false turns it off.
const LOCK = onScreen && spec.lock !== false && !args.includes("--no-lock");
const LOCK_GUARD = LOCK ? `if (!window.__agentGuard) {
  window.__agentGuard = true;
  window.__agentLock = true;
  const hit = (e) => { const b = document.getElementById('__agent_take'); if (!b || e.clientX === undefined) return false; const r = b.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
  const stop = (e) => {
    if (!e.isTrusted || !window.__agentLock) return;
    if (e.type === 'pointerdown' && hit(e)) {
      window.__agentLock = false; window.__agentTakeover = true;
      try { localStorage.setItem('__agentTakeover', '1'); } catch {}
      const t = document.getElementById('__agent_take'); if (t) t.textContent = 'Taken over: the agent stops after this step';
    }
    e.preventDefault(); e.stopImmediatePropagation();
  };
  for (const t of ['pointerdown','pointerup','pointermove','mousedown','mouseup','mousemove','click','dblclick','auxclick','contextmenu','wheel','touchstart','touchmove','touchend','keydown','keyup','keypress','beforeinput','paste','cut','copy','drop','dragstart','dragover'])
    addEventListener(t, stop, { capture: true, passive: false });
}` : "";

const OVERLAY = `(() => {
  ${STILL}
  ${LOCK_GUARD}
  // Both checked, so a page set up by an older runner gets the marks too.
  if (document.getElementById('__agent_caption') && window.__agentFx && document.getElementById('__agent_fx')) return true;
  document.querySelectorAll('#__agent_caption, #__agent_fx, #__agent_dot, #__agent_hud').forEach((el) => el.remove());
  // The heads-up bar: which test, which step, what it is doing. It sits at
  // the top, and moves to the bottom when the target is up there.
  const hud = document.createElement('div');
  hud.id = '__agent_hud';
  hud.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:2147483647;width:min(760px,calc(100vw - 24px));display:none;border-radius:10px;overflow:hidden;background:rgba(17,24,39,.94);color:#fff;font:13px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;pointer-events:none;box-shadow:0 6px 24px rgba(0,0,0,.35)';
  hud.innerHTML =
    '<div style="display:flex;align-items:center;gap:8px;padding:8px 12px 4px">' +
      '<span id="__agent_rec" style="width:9px;height:9px;border-radius:50%;background:#ef2d2d;box-shadow:0 0 0 3px rgba(239,45,45,.3);flex:none"></span>' +
      '<b id="__agent_hud_test" style="font-size:12px;letter-spacing:.02em;color:#fca5a5;text-transform:uppercase;flex:none"></b>' +
      '<span id="__agent_hud_title" style="font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1"></span>' +
    '</div>' +
    '<div id="__agent_caption" style="padding:0 12px 8px 29px;font-weight:600;color:#e5e7eb"></div>' +
    '<div style="height:3px;background:rgba(255,255,255,.12)"><div id="__agent_hud_bar" style="height:3px;width:0;background:#ef2d2d"></div></div>';
  document.body.appendChild(hud);
  ${LOCK ? `{
    // The corner that hands the window back to the person. It takes no
    // pointer events itself (the runner's hit tests must not see it); the
    // guard above checks a trusted press against its box.
    const take = document.createElement('div');
    take.id = '__agent_take';
    take.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:2147483647;padding:7px 12px;border-radius:8px;background:#fff;color:#111827;border:2px solid #ef2d2d;font:700 12px/1.2 -apple-system,sans-serif;pointer-events:none;box-shadow:0 4px 14px rgba(0,0,0,.3)';
    take.textContent = 'Agent is testing — click here to take over';
    document.body.appendChild(take);
  }` : ""}
  // The pointer marks. Nothing here animates by itself: WebKit pauses
  // animations in a window that is not on screen, so the runner moves them a
  // step at a time and the recording sees each step.
  const RED = '#ef2d2d';
  const layer = document.createElement('div');
  layer.id = '__agent_fx';
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none';
  layer.innerHTML =
    // A spotlight: everything but the target dims, so the eye goes there.
    '<div id="__agent_spot" style="position:fixed;display:none;border-radius:8px;box-shadow:0 0 0 200vmax rgba(15,23,42,.38)"></div>' +
    // The end of a test: a pass or fail card in the middle.
    '<div id="__agent_card" style="position:fixed;left:50%;top:45%;transform:translate(-50%,-50%);display:none;padding:16px 22px;border-radius:14px;color:#fff;font:700 20px/1.3 -apple-system,sans-serif;max-width:min(640px,90vw);text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.4)"></div>' +
    // The outline round what is about to be acted on, with what is done to it.
    '<div id="__agent_box" style="position:fixed;display:none;border:3px solid ' + RED + ';border-radius:6px;box-shadow:0 0 0 3px rgba(255,255,255,.85),0 0 18px rgba(239,45,45,.55);background:rgba(239,45,45,.08)"></div>' +
    // A drag's path, from where it started to where the pointer is.
    '<svg id="__agent_trail" style="position:fixed;inset:0;width:100%;height:100%;overflow:visible;display:none"><polyline fill="none" stroke="' + RED + '" stroke-width="4" stroke-dasharray="9 6" stroke-linecap="round"/></svg>' +
    // Where the press landed: a ring round a solid centre.
    '<div id="__agent_ring" style="position:fixed;display:none;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;border:4px solid ' + RED + ';background:rgba(239,45,45,.22);box-shadow:0 0 0 3px rgba(255,255,255,.9)"><div style="position:absolute;left:50%;top:50%;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:' + RED + '"></div></div>' +
    // An arrow pointer, tip at the point, as a person's cursor would be.
    '<svg id="__agent_cursor" width="30" height="36" viewBox="0 0 20 24" style="position:fixed;display:none;margin:-2px 0 0 -3px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.5))"><path d="M3 2 L3 19 L7.5 15 L10.5 22 L13.5 20.7 L10.5 14 L16.5 14 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>' +
    // What was done: click, drag, type “…”, or a key.
    '<div id="__agent_tag" style="position:fixed;display:none;padding:3px 8px;border-radius:5px;background:' + RED + ';color:#fff;font:700 12px/1.3 -apple-system,sans-serif;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.4)"></div>';
  document.body.appendChild(layer);
  const $ = (id) => document.getElementById(id);
  const place = (el, x, y) => { el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.display = 'block'; };
  window.__agentFx = {
    cursor(x, y) { place($('__agent_cursor'), x, y); window.__agentAt = [x, y]; return true; },
    box(r, label) {
      const sp = $('__agent_spot');
      sp.style.left = (r.l - 10) + 'px'; sp.style.top = (r.t - 10) + 'px'; sp.style.width = (r.w + 20) + 'px'; sp.style.height = (r.h + 20) + 'px'; sp.style.display = 'block';
      // Keep the bar off the target.
      const h = $('__agent_hud'); const top = r.t < 110;
      h.style.top = top ? 'auto' : '10px'; h.style.bottom = top ? '10px' : 'auto';
      // The take-over corner goes on the other side from the bar.
      const tk = $('__agent_take'); if (tk) { tk.style.top = top ? '10px' : 'auto'; tk.style.bottom = top ? 'auto' : '10px'; }
      const b = $('__agent_box');
      b.style.left = (r.l - 6) + 'px'; b.style.top = (r.t - 6) + 'px'; b.style.width = (r.w + 12) + 'px'; b.style.height = (r.h + 12) + 'px'; b.style.display = 'block';
      if (label) this.tag(r.l - 6, r.t - 30 < 4 ? r.t + r.h + 10 : r.t - 30, label);
      return true;
    },
    ring(x, y, label) { place($('__agent_ring'), x, y); if (label) this.tag(x + 26, y + 18, label); return true; },
    tag(x, y, label) { const t = $('__agent_tag'); t.textContent = label; place(t, Math.min(x, innerWidth - 12 - label.length * 7.5), Math.max(4, Math.min(y, innerHeight - 64))); return true; },
    trail(points) { const s = $('__agent_trail'); s.querySelector('polyline').setAttribute('points', points.map((p) => p.join(',')).join(' ')); s.style.display = points.length > 1 ? 'block' : 'none'; return true; },
    clear() { for (const id of ['__agent_box', '__agent_ring', '__agent_tag', '__agent_trail', '__agent_spot', '__agent_card']) $(id).style.display = 'none'; return true; },
    hud(h) {
      const el = $('__agent_hud');
      if (!h) { el.style.display = 'none'; return true; }
      $('__agent_hud_test').textContent = h.test || '';
      $('__agent_hud_title').textContent = h.title || '';
      $('__agent_caption').textContent = h.step || '';
      $('__agent_hud_bar').style.width = (h.progress || 0) * 100 + '%';
      el.style.display = 'block';
      return true;
    },
    card(ok, text) {
      const c = $('__agent_card');
      c.textContent = (ok ? '✓ ' : '✗ ') + text;
      c.style.background = ok ? 'rgba(22,163,74,.95)' : 'rgba(220,38,38,.95)';
      c.style.display = 'block';
      $('__agent_spot').style.display = 'none';
      return true;
    },
    unlock() { window.__agentLock = false; for (const id of ['__agent_take', '__agent_hud']) { const e = $(id); if (e) e.remove(); } return true; },
  };
  return true;
})()`;
// Where the run is, for the heads-up bar: set by the test loop and runList.
const where = { test: 0, tests: 0, title: "", step: 0, steps: 0 };
const caption = (text) => {
  const h = where.tests && (text || where.title)
    ? {
      test: `Test ${where.test} of ${where.tests}${where.steps ? ` · step ${Math.min(where.step, where.steps)}/${where.steps}` : ""}`,
      title: where.title,
      step: text,
      progress: where.steps ? (where.test - 1 + Math.min(where.step, where.steps) / where.steps) / where.tests : (where.test - 1) / where.tests,
    }
    : text ? { test: "", title: "", step: text, progress: 0 } : null;
  return js(`(() => { ${OVERLAY}; return window.__agentFx.hud(${JSON.stringify(h)}); })()`);
};
// Calls into the marks layer, setting it up first if a reload lost it.
const fx = (call) => js(`(() => { ${OVERLAY}; return window.__agentFx.${call}; })()`);
// The cursor glides from where it was to the point, so a viewer's eye
// follows it there, then the target is outlined and named for a moment
// before anything happens to it.
async function showPointer(p, label) {
  const from = await js("window.__agentAt || null");
  const [x0, y0] = Array.isArray(from) ? from : [p.x - 140, p.y + 90];
  const n = 5;
  await fx("clear()");
  for (let i = 1; i <= n; i++) {
    const e = 1 - (1 - i / n) ** 3; // ease out: fast, then settling on the target
    await fx(`cursor(${x0 + (p.x - x0) * e}, ${y0 + (p.y - y0) * e})`);
    await sleep(35);
  }
  if (p.rect) await fx(`box(${JSON.stringify(p.rect)}, ${JSON.stringify(label)})`);
  else await fx(`tag(${p.x + 26}, ${p.y + 18}, ${JSON.stringify(label)})`);
  await sleep(spec.aim ?? 380);
}

// Finds one element and its centre. A target is {css}, {text} (visible text,
// aria-label or title), {xpath}, {el} (a script that returns the element, for
// one worked out by an earlier step), or {x, y} in CSS pixels. nth picks among
// several matches; without it, more than one is an error.
const FIND = `(t) => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  let els = [];
  if (t.el) { const v = (0, eval)(t.el); els = (v instanceof Element ? [v] : [...(v || [])]); }
  else if (t.css) els = [...document.querySelectorAll(t.css)];
  else if (t.xpath) { const it = document.evaluate(t.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); for (let i = 0; i < it.snapshotLength; i++) els.push(it.snapshotItem(i)); }
  else if (t.text) {
    const want = t.text.trim();
    const all = [...document.querySelectorAll('button,a,[role],input,textarea,select,label,h1,h2,h3,li,span,div,p,summary')];
    // innerText, not textContent: it puts the breaks a person sees between blocks.
    const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.innerText || '').replace(/\\s+/g, ' ').trim();
    // Exact first, then contains; innermost wins, so a button beats the row around it.
    let hits = all.filter((el) => name(el) === want);
    if (hits.length === 0) hits = all.filter((el) => name(el).includes(want));
    els = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
  }
  if (t.within) { const box = document.querySelector(t.within); els = els.filter((el) => box && box.contains(el)); }
  // The runner's own caption and dot are never what a test means.
  els = els.filter((el) => visible(el) && !el.closest('[id^="__agent_"]'));
  if (t.nth === undefined && els.length > 1) return { error: 'ambiguous', count: els.length, names: els.slice(0, 6).map((e) => (e.getAttribute('aria-label') || e.textContent || e.tagName).trim().slice(0, 60)) };
  const el = els[t.nth ?? 0];
  if (!el) return { error: 'not found' };
  // A person scrolls to what they are about to use; a point off screen hits nothing.
  // Covered counts as off screen too: a sticky header over it takes the click.
  const onTop = (rr) => { const at = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2); return !!at && (at === el || el.contains(at) || !!at.closest('[id^="__agent_"]') || (at.closest('label') && (at.closest('label').control === el || at.closest('label').contains(el)))); };
  const r0 = el.getBoundingClientRect();
  if (r0.top < 0 || r0.left < 0 || r0.bottom > innerHeight || r0.right > innerWidth || !onTop(r0)) {
    // Pinned heads can sit over the centre of a scroller; try the far edges too.
    for (const at of [{ block: 'center', inline: 'center' }, { block: 'end', inline: 'end' }, { block: 'nearest', inline: 'nearest' }]) {
      el.scrollIntoView(at);
      if (onTop(el.getBoundingClientRect())) break;
    }
  }
  const r = el.getBoundingClientRect();
  if (!onTop(r)) { const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { error: 'covered by ' + (at ? at.tagName + ' ' + (at.getAttribute('aria-label') || at.textContent || '').trim().slice(0, 60) : 'nothing') }; }
  return { x: r.left + r.width / 2 + (t.dx ?? 0), y: r.top + r.height / 2 + (t.dy ?? 0), rect: { l: r.left, t: r.top, w: r.width, h: r.height }, tag: el.tagName, name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 80) };
}`;
async function locate(t) {
  if (typeof t === "string") t = { text: t };
  if (t.x !== undefined && t.y !== undefined && !t.css && !t.text && !t.xpath && !t.el) return { x: t.x, y: t.y, name: `(${t.x}, ${t.y})` };
  const hit = await js(`(${FIND})(${JSON.stringify(t)})`);
  if (!hit || typeof hit !== "object" || hit.error || !Number.isFinite(hit.x) || !Number.isFinite(hit.y)) throw new Error(`target ${JSON.stringify(t)}: ${hit?.error ?? `no usable answer: ${String(JSON.stringify(hit)).slice(0, 120)}`}${hit?.names ? ` (${hit.names.join(" | ")})` : ""}`);
  return hit;
}

// Real pointer events at a point, as a person's click makes them: down, up,
// then click. The grid patches on pointerdown/up and ignores a bare click.
const POINTER = `(x, y, kind, opts) => {
  const el = document.elementFromPoint(x, y);
  if (!el) return { error: 'nothing at ' + x + ',' + y };
  const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, shiftKey: !!opts.shift, metaKey: !!opts.meta, altKey: !!opts.alt, ctrlKey: !!opts.ctrl };
  const fire = (type, extra = {}) => el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, { ...base, ...extra }) : new MouseEvent(type, { ...base, ...extra }));
  if (kind === 'hover') { fire('pointermove', { buttons: 0 }); fire('mousemove'); fire('pointerover'); fire('mouseover'); return { ok: el.tagName }; }
  if (kind === 'down') { fire('pointerdown', { buttons: 1 }); fire('mousedown', { buttons: 1 }); return { ok: el.tagName }; }
  if (kind === 'move') { fire('pointermove', { buttons: 1 }); fire('mousemove', { buttons: 1 }); return { ok: el.tagName }; }
  if (kind === 'up') { fire('pointerup'); fire('mouseup'); return { ok: el.tagName }; }
  if (kind === 'upclick') { fire('pointerup', { detail: 1 }); fire('mouseup', { detail: 1 }); fire('click', { detail: 1 }); if (el.focus && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName)) el.focus(); return { ok: el.tagName }; }
  const clicks = kind === 'double' ? 2 : 1;
  for (let i = 1; i <= clicks; i++) { fire('pointerdown', { buttons: 1, detail: i }); fire('mousedown', { buttons: 1, detail: i }); fire('pointerup', { detail: i }); fire('mouseup', { detail: i }); fire('click', { detail: i }); if (el.focus && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(el.tagName)) el.focus(); }
  if (kind === 'double') fire('dblclick', { detail: 2 });
  if (kind === 'context') fire('contextmenu', { button: 2 });
  return { ok: el.tagName };
}`;
const pointer = async (x, y, kind, opts = {}) => {
  const r = await js(`(${POINTER})(${x}, ${y}, ${JSON.stringify(kind)}, ${JSON.stringify(opts)})`);
  if (r?.error) throw new Error(r.error);
  return r;
};

// Typing into a field the way React hears it: the native value setter, then
// an input event per character, so controlled inputs keep up.
const TYPE = `(x, y, text, clear) => {
  let el = document.elementFromPoint(x, y);
  while (el && !/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.isContentEditable) el = el.parentElement;
  if (!el) return { error: 'no text field there' };
  el.focus();
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
  let v = clear ? '' : el.value;
  if (clear) { set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); }
  for (const ch of text) { v += ch; set.call(el, v); el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' })); }
  return { ok: el.value };
}`;
const KEY = `(key, mods) => {
  const el = document.activeElement || document.body;
  const o = { key, bubbles: true, cancelable: true, metaKey: mods.includes('Meta'), shiftKey: mods.includes('Shift'), altKey: mods.includes('Alt'), ctrlKey: mods.includes('Control') };
  el.dispatchEvent(new KeyboardEvent('keydown', o));
  el.dispatchEvent(new KeyboardEvent('keyup', o));
  if (key === 'Enter' && el.form === undefined) {}
  return { ok: el.tagName };
}`;

// ---------- recording ----------
class Recorder {
  constructor(dir) {
    this.dir = dir;
    this.frames = [];
    this.on = false;
  }
  async start() {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.on = true;
    this.loop = (async () => {
      let n = 0;
      while (this.on) {
        const t = Date.now();
        const file = join(this.dir, `f${String(n++).padStart(5, "0")}.png`);
        try {
          await app.screenshot(file, windowId ?? "main");
          this.frames.push({ file, t });
        } catch {
          // A frame lost while the page reloads is not worth failing a test.
        }
        const wait = 1000 / fps - (Date.now() - t);
        if (wait > 0) await sleep(wait);
      }
    })();
  }
  /** One more frame now, so the last state is in the recording. */
  async stop(hold = 1200) {
    await sleep(hold);
    this.on = false;
    await this.loop;
    return this.frames;
  }
}

// Frames to a GIF and an MP4, each frame shown for as long as it really
// lasted, so a slow step reads slow.
function encode(frames, base) {
  if (frames.length === 0) return {};
  const list = join(dirname(frames[0].file), "frames.txt");
  const lines = [];
  frames.forEach((f, i) => {
    const next = frames[i + 1]?.t ?? f.t + 1000;
    lines.push(`file '${f.file}'`, `duration ${Math.max(0.05, (next - f.t) / 1000).toFixed(3)}`);
  });
  lines.push(`file '${frames[frames.length - 1].file}'`);
  writeFileSync(list, lines.join("\n"));
  const gif = `${base}.gif`;
  const mp4 = `${base}.mp4`;
  const ff = (a) => spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...a], { encoding: "utf8" });
  const g = ff(["-f", "concat", "-safe", "0", "-i", list, "-vf", "fps=8,scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", gif]);
  const m = ff(["-f", "concat", "-safe", "0", "-i", list, "-vf", "fps=15,scale=1600:-2:flags=lanczos,format=yuv420p", "-c:v", "libx264", "-crf", "26", "-movflags", "+faststart", mp4]);
  return { gif: g.status === 0 ? gif : undefined, mp4: m.status === 0 ? mp4 : undefined, error: [g.stderr, m.stderr].filter(Boolean).join("\n") || undefined };
}

// ---------- steps ----------
const describe = (s) => {
  const k = Object.keys(s).find((x) => !["say", "nth", "within", "timeout", "window", "optional", "when", "hold", "modifiers"].includes(x));
  if (!k) return s.window !== undefined ? `window ${JSON.stringify(s.window)}` : "step";
  const v = s[k];
  const t = typeof v === "string" ? `“${v}”` : v?.text ? `“${v.text}”` : v?.css ? v.css : JSON.stringify(v);
  return `${k} ${t}`.slice(0, 140);
};

const prepared = new Set();
async function runStep(s, record) {
  // window: "main", an exact label, or {match: "popout-gear"} for the one
  // window whose label holds that text, as pop-out labels carry an id.
  if (s.window !== undefined) {
    if (s.window && typeof s.window === "object") {
      const hits = (await app.windows()).filter((w) => `${w.label} ${w.url}`.includes(s.window.match)).map((w) => w.label);
      if (hits.length !== 1) throw new Error(`window ${JSON.stringify(s.window)}: ${hits.length} match (${hits.join(", ")})`);
      windowId = hits[0] === "main" ? undefined : hits[0];
    } else windowId = s.window && s.window !== "main" ? s.window : undefined;
  }
  // Each window, once: the still-animations style and the caption layer. A
  // reload loses them, so a failed check is retried on the next step.
  const w = windowId ?? "main";
  if (!prepared.has(w)) {
    if (await js(OVERLAY).catch(() => false)) prepared.add(w);
  }
  // A step can depend on the state the app is in, e.g. clear a cell only if
  // an earlier run left it patched. A false "when" skips the step.
  if (s.when !== undefined && !(await js(s.when))) return `skipped, since ${s.when} is false`;
  const say = s.say ?? describe(s);
  if (record) await caption(say);
  const target = (v) => (typeof v === "string" ? { text: v, nth: s.nth, within: s.within } : { nth: s.nth, within: s.within, ...v });
  const timeout = s.timeout ?? 5000;

  if (s.click || s.doubleClick || s.rightClick || s.hover) {
    const kind = s.click ? "click" : s.doubleClick ? "double" : s.rightClick ? "context" : "hover";
    const p = await locate(target(s.click ?? s.doubleClick ?? s.rightClick ?? s.hover));
    const mods = s.modifiers ? Object.fromEntries(s.modifiers.map((m) => [m.toLowerCase(), true])) : {};
    const label = [...(s.modifiers ?? []), { click: "click", double: "double-click", context: "right-click", hover: "hover" }[kind]].join("+");
    if (record) await showPointer(p, label);
    if (kind === "click") {
      // Down and up as separate turns, a moment apart, as a hand makes them:
      // React draws between them, and handlers that start on down see it.
      await pointer(p.x, p.y, "down", mods);
      if (record) await fx(`ring(${p.x}, ${p.y})`);
      await sleep(60);
      await pointer(p.x, p.y, "upclick", mods);
    } else {
      await pointer(p.x, p.y, kind, mods);
      if (record && kind !== "hover") await fx(`ring(${p.x}, ${p.y})`);
    }
    return `${kind} ${p.name || p.tag} at ${Math.round(p.x)},${Math.round(p.y)}`;
  }
  if (s.drag) {
    const a = await locate(target(s.drag.from));
    const b = await locate(target(s.drag.to));
    const mods = Object.fromEntries((s.modifiers ?? []).map((m) => [m.toLowerCase(), true]));
    if (record) {
      await showPointer(a, "drag from here");
      await fx(`ring(${a.x}, ${a.y})`);
    }
    await pointer(a.x, a.y, "down", mods);
    // Slower when recorded, so the path is seen being drawn.
    const n = s.drag.steps ?? (record ? 10 : 8);
    const path = [[a.x, a.y]];
    for (let i = 1; i <= n; i++) {
      const x = a.x + ((b.x - a.x) * i) / n;
      const y = a.y + ((b.y - a.y) * i) / n;
      path.push([x, y]);
      if (record) await fx(`trail(${JSON.stringify(path)}) && window.__agentFx.cursor(${x}, ${y})`);
      await pointer(x, y, "move", mods);
      await sleep(record ? 60 : 40);
    }
    if (record) {
      await fx(`box(${JSON.stringify(b.rect ?? { l: b.x - 8, t: b.y - 8, w: 16, h: 16 })}, "drop here")`);
      await sleep(spec.aim ?? 380);
    }
    await pointer(b.x, b.y, "up", mods);
    return `drag ${a.name || a.tag} (${Math.round(a.x)},${Math.round(a.y)}) to ${b.name || b.tag} (${Math.round(b.x)},${Math.round(b.y)})`;
  }
  if (s.type) {
    const p = await locate(target(s.type.into ?? s.type.target ?? { css: "input:focus, textarea:focus" }));
    const shown = s.type.text.length > 24 ? `${s.type.text.slice(0, 24)}…` : s.type.text;
    if (record) await showPointer(p, `type “${shown}”`);
    const r = await js(`(${TYPE})(${p.x}, ${p.y}, ${JSON.stringify(s.type.text)}, ${!!s.type.clear})`);
    if (r?.error) throw new Error(r.error);
    return `typed “${s.type.text}”, field reads “${r.ok}”`;
  }
  if (s.key) {
    const [key, ...rest] = s.key.split("+").reverse();
    const mods = rest.map((m) => ({ Cmd: "Meta", Command: "Meta", Ctrl: "Control", Option: "Alt", Opt: "Alt" })[m] ?? m);
    // A key has no place on screen; its name shows beside the cursor, or at
    // the foot of the window above the caption.
    if (record) {
      await fx("clear()");
      const at = await js("window.__agentAt || null");
      const [x, y] = Array.isArray(at) ? [at[0] + 26, at[1] + 18] : [12, 1e5];
      await fx(`tag(${x}, ${y}, ${JSON.stringify(`key ${s.key.replace(/Meta|Cmd|Command/, "⌘")}`)})`);
      await sleep(spec.aim ?? 380);
    }
    await js(`(${KEY})(${JSON.stringify(key)}, ${JSON.stringify(mods)})`);
    return `key ${s.key}`;
  }
  if (s.wait) {
    const t0 = Date.now();
    for (;;) {
      try {
        const p = await locate(target(s.wait));
        return `found ${p.name || p.tag} after ${Date.now() - t0} ms`;
      } catch (e) {
        if (Date.now() - t0 > timeout) throw new Error(`waited ${timeout} ms: ${e.message}`);
        await sleep(150);
      }
    }
  }
  if (s.newWindow !== undefined) {
    // A window the step before opened (a pop-out, say): wait for a label not
    // there when the test began, and act in it from here on.
    const t0 = Date.now();
    for (;;) {
      // newWindow: "popout-routing" takes only a window whose label holds that text.
      const fresh = (await app.windows()).filter((w) => !knownWindows.includes(w.label) && (typeof s.newWindow !== "string" || `${w.label} ${w.url}`.includes(s.newWindow))).map((w) => w.label);
      if (fresh.length) {
        windowId = fresh[fresh.length - 1];
        // Known from now on, so a later newWindow waits for another.
        knownWindows.push(windowId);
        await sleep(s.settle ?? 800);
        return `now in window ${windowId}`;
      }
      if (Date.now() - t0 > timeout) throw new Error(`no new window within ${timeout} ms`);
      await sleep(200);
    }
  }
  if (s.windows) return `windows: ${(await windowLabels()).join(", ")}`;
  if (s.repeat) {
    // Do a step again until a script says it is done, e.g. Next tip until a tip shows.
    for (let i = 0; i <= (s.max ?? 30); i++) {
      if (await js(`(() => { try { return !!(${s.until}) } catch { return false } })()`)) return `done after ${i} times`;
      await runStep(s.repeat, record);
      await sleep(s.gap ?? 250);
    }
    throw new Error(`${s.until} still false after ${s.max ?? 30} times`);
  }
  if (s.scrollUntil) {
    // For lists that draw only what is in view, like the routing grid: scroll
    // a step at a time until the script finds what it is after.
    const u = s.scrollUntil;
    const by = { x: u.dx ?? 0, y: u.dy ?? 300 };
    const found = () => js(`(() => { try { return !!(${u.find}) } catch { return false } })()`);
    // A list that draws in view may draw on the next frame, and a window off
    // screen gets frames late: look a few times before scrolling on.
    const settled = async () => {
      for (let k = 0; k < 6; k++) {
        if (await found()) return true;
        await sleep(150);
      }
      return false;
    };
    for (let i = 0; i <= (u.max ?? 60); i++) {
      if (await settled()) return `found after ${i} scrolls`;
      const moved = await js(`(() => { const el = document.querySelector(${JSON.stringify(u.within)}); if (!el) return false; const a = [el.scrollLeft, el.scrollTop]; el.scrollBy(${by.x}, ${by.y}); el.dispatchEvent(new Event('scroll')); return a[0] !== el.scrollLeft || a[1] !== el.scrollTop; })()`);
      if (!moved) break;
    }
    if (await settled()) return "found at the end";
    throw new Error(`scrolled ${u.within} to its end without finding ${u.find}`);
  }
  if (s.goto) {
    // A page by address, relative to the one showing. A reload loses the
    // marks layer; the next step puts it back.
    await app.goto(s.goto, windowId ?? "main");
    prepared.delete(windowId ?? "main");
    await sleep(s.settle ?? 300);
    return `went to ${s.goto}`;
  }
  if (s.expect) return expectStep(s.expect, timeout);
  if (s.js) {
    const r = await js(s.js);
    // Kept by the runner, not the page, so a value read in one window can be
    // checked in another (expect.equalsVar).
    if (s.save) vars[s.save] = r;
    return `js → ${String(JSON.stringify(r)).slice(0, 300)}`;
  }
  if (s.pause) {
    await sleep(s.pause);
    return `paused ${s.pause} ms`;
  }
  if (s.resize) {
    await js(`true`);
    return `resize skipped`;
  }
  if (s.say !== undefined) return `said “${s.say}”`;
  if (s.window !== undefined) return `now in window ${windowId ?? "main"}`;
  throw new Error(`unknown step ${JSON.stringify(s)}`);
}

// An expectation is retried until it holds or the timeout runs out, since
// React may not have drawn yet. Forms:
//   {css, count}         how many match
//   {css|text, absent}   none match
//   {css|text, contains} the element's text contains this
//   {css, attr, equals}  an attribute's value
//   {js, equals}         a script's value, compared as JSON
//   {js, truthy: true}
async function expectStep(e, timeout) {
  const t0 = Date.now();
  let last = "";
  for (;;) {
    const r = await js(`(() => { try {
      const e = ${JSON.stringify(e)};
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      if (e.js) { const v = (0, eval)(e.js); return { got: v }; }
      let els = e.css ? [...document.querySelectorAll(e.css)].filter(vis) : [];
      if (e.text && !e.css) { const want = e.text; els = [...document.querySelectorAll('body *')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.includes(want))); }
      if (e.within) { const box = document.querySelector(e.within); els = els.filter((el) => box && box.contains(el)); }
      els = els.filter((el) => !el.closest('[id^="__agent_"]'));
      if (e.attr) return { got: els[0] ? els[0].getAttribute(e.attr) : null, n: els.length };
      if (e.contains !== undefined) return { got: els.map((el) => el.textContent.replace(/\\s+/g, ' ').trim()).join(' | ').slice(0, 400), n: els.length };
      return { got: els.length, n: els.length };
    } catch (err) { return { error: String(err) }; } })()`);
    if (r?.error) throw new Error(`expect ${JSON.stringify(e)}: ${r.error}`);
    let ok;
    if (e.absent) ok = r.n === 0;
    else if (e.count !== undefined) ok = r.got === e.count;
    else if (e.contains !== undefined) ok = typeof r.got === "string" && r.got.includes(e.contains);
    else if (e.equalsVar !== undefined) ok = String(r.got) === String(vars[e.equalsVar]); // the bridge hands back a bare true or 3 as JSON, a quoted one as text
    else if (e.equals !== undefined) ok = JSON.stringify(r.got) === JSON.stringify(e.equals);
    else if (e.truthy) ok = !!r.got;
    else if (e.atLeast !== undefined) ok = r.got >= e.atLeast;
    else ok = (r.n ?? 0) > 0;
    last = `got ${String(JSON.stringify(r.got)).slice(0, 300)}`;
    if (ok) return `ok: ${JSON.stringify(e).slice(0, 160)} (${last})`;
    if (Date.now() - t0 > timeout) throw new Error(`expected ${JSON.stringify(e)}, ${last}`);
    await sleep(150);
  }
}

// ---------- run ----------
log(app.started);
await caption("");

const results = [];
class TakenOver extends Error {}
const takenOver = () =>
  LOCK ? js("window.__agentTakeover === true || (() => { try { return localStorage.getItem('__agentTakeover') === '1'; } catch { return false; } })()").catch(() => false) : false;

async function runList(steps, record, logLines) {
  if (record) Object.assign(where, { step: 0, steps: steps.length });
  for (const [i, s] of steps.entries()) {
    if (await takenOver()) throw new TakenOver("the person took over the window");
    if (record) where.step = i + 1;
    const t = Date.now();
    try {
      const what = await runStep(s, record);
      logLines.push(`${String(i + 1).padStart(2)}. ${s.say ?? describe(s)} → ${what} (${Date.now() - t} ms)`);
      if (record) await sleep(s.hold ?? spec.hold ?? 450);
    } catch (e) {
      if (s.optional) {
        logLines.push(`${String(i + 1).padStart(2)}. ${s.say ?? describe(s)} → skipped: ${e.message}`);
        continue;
      }
      logLines.push(`${String(i + 1).padStart(2)}. ${s.say ?? describe(s)} → FAILED: ${e.message}`);
      throw e;
    }
  }
}

if (spec.setup?.length) {
  const lines = [];
  try {
    await runList(spec.setup, false, lines);
    log("setup ok\n" + lines.join("\n"));
  } catch (e) {
    log("setup failed:\n" + lines.join("\n"));
    await app.stop();
    process.exit(1);
  }
}

// A fresh run starts unlocked from any earlier take over.
await js("(() => { try { localStorage.removeItem('__agentTakeover'); } catch {} return true; })()").catch(() => {});
const chosen = spec.tests.filter((t) => !only || only.includes(t.name));
let stopped = false;
for (const test of spec.tests) {
  if (only && !only.includes(test.name)) continue;
  if (stopped) {
    if (test.match) results.push({ match: test.match, status: "skip", note: "Not run: the person took over the window during an earlier test." });
    continue;
  }
  Object.assign(where, { test: chosen.indexOf(test) + 1, tests: chosen.length, title: test.title ?? test.name, step: 0, steps: 0 });
  // A test with no match is a helper, run for its recording, not a checklist item.
  log(`\n▶ ${test.name}`);
  const lines = [];
  windowId = spec.window;
  // A test left half done (a dialog open, a field mid-edit) must not spoil
  // the next: the spec's beforeEach puts the app back, and its failures are ignored.
  for (const st of spec.beforeEach ?? []) await runStep(st, false).catch(() => {});
  // Windows open now are not new; a newWindow in before still finds the one it opens.
  knownWindows = await windowLabels().catch(() => ["main"]);
  try {
    if (test.before?.length) await runList(test.before, false, lines);
  } catch (e) {
    results.push({ match: test.match, status: "skip", note: `setup for this test failed: ${e.message}`, evidence: lines.join("\n") });
    log(`  skip (its setup failed): ${e.message}`);
    continue;
  }
  knownWindows = await windowLabels().catch(() => ["main"]);
  // Errors the page logs during a test are evidence even when the test passes.
  await js(`(() => { if (window.__agentErrors) { window.__agentErrors.length = 0; return true; } window.__agentErrors = []; const e = console.error.bind(console); console.error = (...a) => { window.__agentErrors.push(a.map(String).join(' ').slice(0, 300)); e(...a); }; addEventListener('error', (ev) => window.__agentErrors.push('uncaught: ' + ev.message)); addEventListener('unhandledrejection', (ev) => window.__agentErrors.push('unhandled rejection: ' + String(ev.reason).slice(0, 300))); return true; })()`).catch(() => {});
  const rec = new Recorder(join(outDir, ".frames", test.name));
  await rec.start();
  let error;
  try {
    await runList(test.steps, true, lines);
    await caption("passed");
    await fx(`card(true, ${JSON.stringify(test.title ?? test.name)})`).catch(() => {});
  } catch (e) {
    error = e;
    await caption(`failed: ${e.message}`.slice(0, 200));
    await fx(`card(false, ${JSON.stringify(`${test.title ?? test.name}: ${e.message}`.slice(0, 160))})`).catch(() => {});
  }
  // Long enough for the card to be read in the recording.
  await sleep(spec.resultHold ?? 900);
  const frames = await rec.stop();
  const prevWindow = windowId;
  windowId = spec.window;
  const errs = await js("window.__agentErrors || []").catch(() => []);
  if (Array.isArray(errs) && errs.length) lines.push(`Console errors in the main window during the test:\n  ${errs.slice(0, 10).join("\n  ")}`);
  windowId = prevWindow;
  await caption("");
  const media = encode(frames, join(outDir, test.name));
  if (media.error) lines.push(`(encoding: ${media.error.trim()})`);
  const took = error instanceof TakenOver;
  if (took) stopped = true;
  const status = took ? "skip" : error ? "fail" : "pass";
  log(`  ${status}${error ? `: ${error.message}` : ""} — ${frames.length} frames${media.gif ? `, ${media.gif}` : ""}`);
  results.push({
    match: test.match,
    status,
    // "explain" is what the spec's author knows about this test either way,
    // such as a finding read from the code that the run alone cannot show.
    note: took ? "Not finished: the person took over the window during this test." : [error ? `Failed: ${error.message}` : test.note ?? (webUrl ? "Ran in the browser through Playwright; see the recording." : "Ran in the app through the MCP bridge; see the recording."), test.explain].filter(Boolean).join(" "),
    evidence: lines.join("\n"),
    ...(media.gif && !took ? { gif: media.gif } : {}),
    ...(media.mp4 && !took ? { video: media.mp4 } : {}),
  });
  try {
    if (test.after?.length) await runList(test.after, false, []);
  } catch {
    // Tidying up after a test does not change its result.
  }
}

// Hand every window back, and clear the bar.
for (const label of await windowLabels().catch(() => ["main"])) {
  await app.eval("(() => { window.__agentFx && window.__agentFx.clear(); window.__agentFx && window.__agentFx.unlock(); return true; })()", label).catch(() => {});
}
if (stopped) log("\nStopped: the person took over the window.");
if (!spec.keepFrames) rmSync(join(outDir, ".frames"), { recursive: true, force: true });
const resultsPath = flag("results", join(outDir, "results.json"));
writeFileSync(resultsPath, JSON.stringify(results, null, 2));
const pass = results.filter((r) => r.status === "pass").length;
log(`\n${pass}/${results.length} passed. Results: ${resultsPath}`);
await app.stop();
process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
