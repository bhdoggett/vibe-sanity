import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { checkSpec, type Hud, hudFor, LOCKED_EVENTS, lockGuardScript, type Where } from "./hud.ts";

// ---------- checkSpec ----------

test("checkSpec: a good spec has no problems", () => {
  assert.deepEqual(checkSpec({ tests: [{ name: "add-one", steps: [] }, { name: "v1.2_b", steps: [{ click: "x" }], before: [] }] }), []);
});

test("checkSpec: names every problem instead of crashing mid-run", () => {
  assert.deepEqual(checkSpec(null), ["the spec must be a JSON object"]);
  assert.deepEqual(checkSpec({ tests: [] }), ['"tests" must be a non-empty array']);
  assert.deepEqual(checkSpec({ tests: [{ id: "x", steps: [] }, { name: "a b", steps: [] }, { name: "ok" }, { name: "ok", steps: [] }, { name: "z", steps: [], after: "nope" }] }), [
    'tests[0] needs a "name" made of letters, digits, ".", "_" or "-" (it names the recording files)',
    'tests[1] needs a "name" made of letters, digits, ".", "_" or "-" (it names the recording files)',
    'tests[2] ("ok") needs a "steps" array',
    'tests[3]: the name "ok" is used twice, so one recording would overwrite the other',
    'tests[4]: "after" must be an array of steps',
  ]);
});

// ---------- hudFor ----------

const at = (w: Partial<Where>): Where => ({ test: 0, tests: 0, title: "", step: 0, steps: 0, ...w });

test("hudFor: test, step and progress through the whole run", () => {
  assert.deepEqual(hudFor(at({ test: 2, tests: 4, title: "Lock stays off", step: 1, steps: 4 }), "Press Lock"), {
    test: "Test 2 of 4 · step 1/4",
    title: "Lock stays off",
    step: "Press Lock",
    progress: (1 + 1 / 4) / 4,
  } satisfies Hud);
});

test("hudFor: the end of a test, and a step count past the end, stay in range", () => {
  const h = hudFor(at({ test: 4, tests: 4, title: "Last", step: 9, steps: 3 }), "passed")!;
  assert.equal(h.test, "Test 4 of 4 · step 3/3");
  assert.equal(h.progress, 1);
});

test("hudFor: before a test's first step there is no step count", () => {
  const h = hudFor(at({ test: 1, tests: 2, title: "First" }), "")!;
  assert.equal(h.test, "Test 1 of 2");
  assert.equal(h.progress, 0);
});

test("hudFor: outside a test it shows the caption alone, or hides", () => {
  assert.deepEqual(hudFor(at({}), "Signing in"), { test: "", title: "", step: "Signing in", progress: 0 });
  assert.equal(hudFor(at({}), ""), null);
});

// ---------- the input lock, in a sandbox ----------

/** A page stand-in: listeners, a take-over box, localStorage. */
function sandbox(opts: { take?: boolean; storage?: boolean } = {}) {
  const listeners = new Map<string, ((e: object) => void)[]>();
  const store = new Map<string, string>();
  const take = { textContent: "Agent is testing", getBoundingClientRect: () => ({ left: 800, right: 1000, top: 560, bottom: 590 }) };
  const ctx: Record<string, unknown> = {
    addEventListener: (type: string, fn: (e: object) => void, o: { capture: boolean; passive: boolean }) => {
      // Fields, not deepEqual: the object comes from the sandbox's realm.
      assert.equal(o.capture, true, "capture, so it runs before the app's handlers");
      assert.equal(o.passive, false, "not passive, so preventDefault works on wheel and touch");
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    document: { getElementById: (id: string) => (id === "__agent_take" && opts.take !== false ? take : null) },
    localStorage: opts.storage === false
      ? { setItem: () => { throw new Error("SecurityError"); } }
      : { setItem: (k: string, v: string) => store.set(k, v) },
  };
  ctx.window = ctx;
  const install = () => runInNewContext(lockGuardScript(), ctx);
  /** Fires an event; returns whether the guard stopped it. */
  const fire = (type: string, init: { isTrusted: boolean; clientX?: number; clientY?: number }) => {
    let stopped = false;
    const e = { type, ...init, preventDefault: () => (stopped = true), stopImmediatePropagation: () => (stopped = true) };
    for (const fn of listeners.get(type) ?? []) fn(e);
    return stopped;
  };
  return { ctx, install, fire, listeners, store, take };
}

test("lock: a person's input is dropped, the runner's goes through", () => {
  const s = sandbox();
  s.install();
  for (const type of ["click", "keydown", "wheel", "pointerdown", "beforeinput", "paste"]) {
    assert.equal(s.fire(type, { isTrusted: true, clientX: 10, clientY: 10 }), true, `trusted ${type}`);
    assert.equal(s.fire(type, { isTrusted: false, clientX: 10, clientY: 10 }), false, `script ${type}`);
  }
});

test("lock: focus events are left alone, since the runner's own focus() makes trusted ones", () => {
  assert.ok(!LOCKED_EVENTS.some((t) => t.startsWith("focus")));
  const s = sandbox();
  s.install();
  assert.equal(s.listeners.has("focusin"), false);
  assert.equal(s.listeners.has("focus"), false);
});

test("lock: a press in the take-over corner hands the window back", () => {
  const s = sandbox();
  s.install();
  assert.equal(s.fire("pointerdown", { isTrusted: true, clientX: 900, clientY: 575 }), true, "the press itself goes no further");
  assert.equal(s.ctx.__agentLock, false);
  assert.equal(s.ctx.__agentTakeover, true);
  assert.equal(s.store.get("__agentTakeover"), "1", "other windows of the app see it too");
  assert.match(s.take.textContent, /Taken over/);
  assert.equal(s.fire("click", { isTrusted: true, clientX: 10, clientY: 10 }), false, "then the person's input works");
});

test("lock: only a pointerdown inside the corner takes over", () => {
  const s = sandbox();
  s.install();
  s.fire("pointerdown", { isTrusted: true, clientX: 799, clientY: 575 }); // just outside
  s.fire("click", { isTrusted: true, clientX: 900, clientY: 575 }); // a click, not a press
  s.fire("pointerdown", { isTrusted: false, clientX: 900, clientY: 575 }); // the runner's own
  s.fire("keydown", { isTrusted: true }); // no position
  assert.equal(s.ctx.__agentLock, true);
  assert.equal(s.ctx.__agentTakeover, undefined);
});

test("lock: no corner, or no localStorage, still works", () => {
  const a = sandbox({ take: false });
  a.install();
  assert.equal(a.fire("pointerdown", { isTrusted: true, clientX: 900, clientY: 575 }), true);
  assert.equal(a.ctx.__agentLock, true);
  const b = sandbox({ storage: false });
  b.install();
  b.fire("pointerdown", { isTrusted: true, clientX: 900, clientY: 575 });
  assert.equal(b.ctx.__agentTakeover, true);
});

test("lock: installing twice adds one set of listeners", () => {
  const s = sandbox();
  s.install();
  s.install();
  assert.equal(s.listeners.get("click")?.length, 1);
});

// ---------- the lock with real input, when Playwright is installed ----------

const pw = new URL("./node_modules/playwright/index.mjs", import.meta.url);
test("lock in a real browser: real clicks and typing are blocked, script events are not", { skip: !existsSync(pw) && "runner packages not installed" }, async () => {
  const { chromium } = await import(pw.href);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<button id=b onclick="n.textContent=+n.textContent+1">Add</button><span id=n>0</span><input id=i>
      <div id="__agent_take" style="position:fixed;right:10px;bottom:10px;width:120px;height:30px;pointer-events:none">take over</div>`);
    await page.evaluate(lockGuardScript());
    const count = () => page.$eval("#n", (e: Element) => e.textContent);
    await page.click("#b", { force: true });
    assert.equal(await count(), "0");
    await page.evaluate(() => document.getElementById("b")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(await count(), "1");
    await page.click("#i", { force: true });
    await page.keyboard.type("hi");
    assert.equal(await page.$eval("#i", (e: HTMLInputElement) => e.value), "");
    const r = await page.$eval("#__agent_take", (e: Element) => e.getBoundingClientRect().toJSON());
    await page.mouse.click(r.x + 10, r.y + 10);
    assert.equal(await page.evaluate(() => (window as any).__agentTakeover), true);
    await page.click("#b", { force: true });
    assert.equal(await count(), "2");
  } finally {
    await browser.close();
  }
});
