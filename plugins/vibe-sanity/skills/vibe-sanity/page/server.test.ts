import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Checklist } from "./checklist.ts";
import { preferredPort, servePage } from "./server.ts";

const list = (key?: string): Checklist => ({
  title: "Server test",
  intro: [],
  sections: [{ heading: "One", notes: [], items: [{ text: "a test", children: [] }] }],
  ...(key ? { key } : {}),
});

/** Starts servePage in this process; resolves with its URL and how it ends. */
async function start(opts: { key?: string; port?: number; timeoutMs?: number }) {
  let ready!: (url: string) => void;
  const listening = new Promise<string>((r) => (ready = r));
  const ended = servePage({
    list: list(opts.key),
    agent: "Agent",
    initial: {},
    open: false,
    port: opts.port,
    timeoutMs: opts.timeoutMs,
    save: async () => {},
    onListen: ready,
  });
  const url = await listening;
  const origin = url.replace(/\/$/, "");
  return { url, ended, finish: () => fetch(new URL("finish", url), { method: "POST", headers: { origin } }) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("preferredPort is stable, in range, and differs for two runs with the same folder name", () => {
  const a = "/work/app/.vibe-sanity/runs/main-abc1234";
  const b = "/work/app-worktree/.vibe-sanity/runs/main-abc1234";
  assert.equal(preferredPort(a), preferredPort(a));
  for (const p of [a, b, "", "/x"].map(preferredPort)) assert.ok(p >= 20000 && p < 40000, String(p));
  assert.notEqual(preferredPort(a), preferredPort(b));
});

test("serve uses the run's preferred port, and any free port when that one is taken", async () => {
  const key = `/tmp/vs-port-test-${process.pid}-${Date.now()}`;
  const first = await start({ key });
  assert.equal(new URL(first.url).port, String(preferredPort(key)));
  await first.finish();
  await first.ended;

  const blocker = createServer();
  await new Promise<void>((r) => blocker.listen(preferredPort(key), "127.0.0.1", r));
  try {
    const second = await start({ key });
    assert.notEqual(new URL(second.url).port, String(preferredPort(key)));
    await second.finish();
    await second.ended;
  } finally {
    blocker.close();
  }
});

test("/ping says when the server stops and does not keep it alive", async () => {
  const s = await start({ port: 0, timeoutMs: 600 });
  const began = Date.now();
  const r = await fetch(new URL("ping", s.url));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(Object.keys(body), ["expires_at"]);
  const at = Date.parse(body.expires_at);
  assert.ok(at > Date.now() && at <= Date.now() + 600, body.expires_at);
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
  assert.ok(Date.now() - began < 1100, `stopped after ${Date.now() - began} ms`);
});

test("any other request resets the idle timer", async () => {
  const s = await start({ port: 0, timeoutMs: 500 });
  const began = Date.now();
  while (Date.now() - began < 1200) {
    assert.equal((await fetch(new URL("state", s.url))).status, 200);
    await sleep(100);
  }
  const { how } = await s.ended;
  assert.equal(how, "timeout");
  assert.ok(Date.now() - began >= 1600, `stopped after ${Date.now() - began} ms`);
});
