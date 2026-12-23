import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { type Checklist, keyId, renderHtml } from "./checklist.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preferredPort, readTheme, servePage, shellWord } from "./server.ts";

const list = (key?: string, home?: string): Checklist => ({
  title: "Server test",
  intro: [],
  sections: [{ heading: "One", notes: [], items: [{ text: "a test", children: [] }] }],
  ...(key ? { key } : {}),
  ...(home ? { home } : {}),
});

/** Starts servePage in this process; resolves with its URL and how it ends. */
async function start(opts: { key?: string; home?: string; port?: number; timeoutMs?: number; prefsFile?: string; gone?: () => boolean; save?: () => Promise<void> }) {
  let ready!: (url: string) => void;
  const listening = new Promise<string>((r) => (ready = r));
  const ended = servePage({
    list: list(opts.key, opts.home),
    agent: "Agent",
    initial: {},
    open: false,
    port: opts.port,
    timeoutMs: opts.timeoutMs,
    save: opts.save ?? (async () => {}),
    gone: opts.gone,
    onListen: ready,
    prefsFile: opts.prefsFile ?? join(mkdtempSync(join(tmpdir(), "vs-prefs-")), "prefs.json"),
  });
  const url = await listening;
  const origin = url.replace(/\/$/, "");
  return { url, origin, ended, finish: () => fetch(new URL("finish", url), { method: "POST", headers: { origin } }) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether something already answers on 127.0.0.1:port. */
function inUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => { s.destroy(); done(true); });
    s.once("error", () => done(false));
  });
}

/** Captures console.error while `fn` runs. */
async function stderrOf<T>(fn: () => Promise<T>): Promise<{ value: T; err: string }> {
  const original = console.error;
  let err = "";
  console.error = (...a: unknown[]) => { err += a.join(" ") + "\n"; };
  try {
    return { value: await fn(), err };
  } finally {
    console.error = original;
  }
}

test("preferredPort is stable, in range, and differs for two runs with the same folder name", () => {
  const a = "/work/app/.vibe-sanity/runs/main-abc1234";
  const b = "/work/app-worktree/.vibe-sanity/runs/main-abc1234";
  assert.equal(preferredPort(a), preferredPort(a));
  for (const p of [a, b, "", "/x"].map(preferredPort)) assert.ok(p >= 20000 && p < 40000, String(p));
  assert.notEqual(preferredPort(a), preferredPort(b));
});

const home = `/tmp/vs-port-test-${process.pid}-${Date.now()}`;

test("serve uses the preferred port of the run's path, whatever its storage key", async (t) => {
  if (await inUse(preferredPort(home))) return t.skip("the preferred port is already in use on this machine");
  const s = await start({ key: `${home}#2026-01-01`, home });
  assert.equal(new URL(s.url).port, String(preferredPort(home)));
  await s.finish();
  await s.ended;
});

for (const host of ["127.0.0.1", "0.0.0.0"]) {
  test(`serve takes any free port, and says so, when another process holds the preferred one on ${host}`, async (t) => {
    const port = preferredPort(home + host);
    if (await inUse(port)) return t.skip("the preferred port is already in use on this machine");
    const blocker = createServer((c) => c.end());
    await new Promise<void>((r) => blocker.listen(port, host, r));
    try {
      const { value: s, err } = await stderrOf(() => start({ key: "k", home: home + host }));
      assert.notEqual(new URL(s.url).port, String(port));
      assert.match(err, new RegExp(`Note: port ${port} is in use; serving on ${new URL(s.url).port}\\.`));
      await s.finish();
      await s.ended;
    } finally {
      blocker.close();
    }
  });
}

test("/ping says when the server stops and which checklist it serves, and does not keep it alive", async () => {
  const s = await start({ port: 0, timeoutMs: 1000, key: "/a/run#1" });
  const began = Date.now();
  const r = await fetch(new URL("ping", s.url));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(Object.keys(body).sort(), ["expires_at", "key"]);
  assert.equal(body.key, keyId("/a/run#1"));
  const at = Date.parse(body.expires_at);
  assert.ok(at > Date.now() && at <= Date.now() + 1000, body.expires_at);
  // Pinging every 100 ms must not stop the idle timer.
  let stop = false;
  const pinging = (async () => {
    while (!stop) {
      await fetch(new URL("ping", s.url)).catch(() => null);
      await sleep(100);
    }
  })();
  const { how } = await s.ended;
  stop = true;
  await pinging;
  assert.equal(how, "timeout");
  // Generous: a slow runner may be late, but pinging for long must not have kept it alive.
  assert.ok(Date.now() - began < 4000, `stopped after ${Date.now() - began} ms`);
});

test("any other request resets the idle timer", async () => {
  const s = await start({ port: 0, timeoutMs: 800 });
  const began = Date.now();
  while (Date.now() - began < 2000) {
    assert.equal((await fetch(new URL("state", s.url))).status, 200);
    await sleep(100);
  }
  const { how } = await s.ended;
  assert.equal(how, "timeout");
  assert.ok(Date.now() - began >= 2000 + 700, `stopped after ${Date.now() - began} ms`);
});

test("a save from another checklist's page is refused with 409 and changes nothing", async () => {
  const s = await start({ port: 0, key: "/a/run#1" });
  const put = (key: string | undefined, state: unknown) => fetch(new URL("state", s.url), {
    method: "PUT",
    headers: { origin: s.origin, "content-type": "application/json", ...(key ? { "x-vibe-sanity-key": key } : {}) },
    body: JSON.stringify(state),
  });
  assert.equal((await put(keyId("/a/run#1"), { a: { done: true } })).status, 204);
  assert.equal((await put(keyId("/b/run#1"), { a: { problem: true } })).status, 409);
  assert.deepEqual(await (await fetch(new URL("state", s.url))).json(), { a: { done: true } });
  await s.finish();
  const { state } = await s.ended;
  assert.deepEqual(state, { a: { done: true } });
});

test("shellWord quotes only when needed", () => {
  assert.equal(shellWord("/a/b-c.ts"), "/a/b-c.ts");
  assert.equal(shellWord("/my runs/it's"), `'/my runs/it'\\''s'`);
});

test("the stopped banner shows the restart command, escaped, with a copy button", () => {
  const html = renderHtml({ title: "T", intro: [], sections: [] }, { served: true, agent: "Claude", restart: "node /x/cli.ts serve '/a <b>'" });
  assert.match(html, /Ask Claude to run <code id="restart-cmd">node \/x\/cli\.ts serve '\/a &lt;b&gt;'<\/code> <button type="button" class="copy-cmd">copy<\/button> then reload this page/);
  assert.doesNotMatch(renderHtml({ title: "T", intro: [], sections: [] }, { served: true }), /id="restart-cmd"/);
});

test("a theme picked on one served checklist shows on every other, from the first paint", async () => {
  const prefsFile = join(mkdtempSync(join(tmpdir(), "vs-prefs-")), "prefs.json");
  writeFileSync(prefsFile, JSON.stringify({ other: 1 }));
  const a = await start({ key: "/a", port: 0, prefsFile });
  const b = await start({ key: "/b", port: 0, prefsFile });
  const put = (s: typeof a, body: unknown, key = keyId("/" + (s === a ? "a" : "b"))) =>
    fetch(new URL("theme", s.url), { method: "PUT", headers: { origin: s.origin, "content-type": "application/json", "x-vibe-sanity-key": key }, body: JSON.stringify(body) });
  const page = async (s: typeof a) => (await fetch(s.url, { headers: { origin: s.origin } })).text();
  try {
    assert.match(await page(b), /<html lang="en">/);
    assert.equal((await put(a, { theme: "dark" })).status, 204);
    assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { other: 1, theme: "dark" });
    assert.match(await page(a), /<html lang="en" data-theme="dark">/);
    assert.match(await page(b), /<html lang="en" data-theme="dark">/);
    // Back to the system: the pick is dropped, other prefs stay.
    assert.equal((await put(b, { theme: null })).status, 204);
    assert.equal(readTheme(prefsFile), null);
    assert.deepEqual(JSON.parse(readFileSync(prefsFile, "utf8")), { other: 1 });
    assert.match(await page(a), /<html lang="en">/);
    // Only dark, light or none; and only from this checklist's own page.
    assert.equal((await put(a, { theme: "blue" })).status, 400);
    assert.equal((await put(a, { theme: "dark" }, "someone-else")).status, 409);
    assert.equal(readTheme(prefsFile), null);
  } finally {
    await a.finish();
    await b.finish();
    await Promise.all([a.ended, b.ended]);
  }
});

test("a served page takes its theme from the server; a saved page keeps it in the browser", () => {
  const served = renderHtml(list(), { served: true, theme: "light" });
  assert.match(served, /<html lang="en" data-theme="light">/);
  assert.ok(!served.includes("localStorage.getItem('vibe-sanity:theme')"));
  assert.ok(served.includes("fetch('/theme', { method: 'PUT'"));
  const saved = renderHtml(list(), { theme: "light" });
  assert.match(saved, /<html lang="en">/);
  assert.ok(saved.includes("localStorage.getItem('vibe-sanity:theme')"));
});

test("a served checklist that is gone stops the server at the next request, a ping included, or at the timeout, with no save", async () => {
  for (const poke of ["ping", "finish", "timeout"]) {
    let gone = false;
    let saves = 0;
    const s = await start({ port: 0, timeoutMs: poke === "timeout" ? 300 : undefined, gone: () => gone, save: async () => void saves++ });
    gone = true;
    const before = saves;
    if (poke === "ping") assert.equal((await fetch(new URL("ping", s.url))).status, 410);
    if (poke === "finish") assert.equal((await s.finish()).status, 410);
    assert.equal((await s.ended).how, "gone", poke);
    assert.equal(saves, before, poke);
  }
});

test("a served page has its own words for a run that is gone, without the advice to serve it again", () => {
  const html = renderHtml(list(), { served: true });
  assert.match(html, /r\.status === 410/);
  assert.match(html, /This run was removed or replaced by another one, so ticks on this page can no longer be saved\./);
});
