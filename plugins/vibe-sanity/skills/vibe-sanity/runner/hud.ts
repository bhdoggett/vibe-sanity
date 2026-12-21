/**
 * The parts of the runner that can be tested without an app: checking a
 * spec, what the heads-up bar says, and the script that pauses a person's
 * input while a test drives their window. run.mjs imports these.
 */

/** Every problem with a spec, as readable lines; empty means it can run. */
export function checkSpec(spec: unknown): string[] {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["the spec must be a JSON object"];
  const tests = (spec as { tests?: unknown }).tests;
  if (!Array.isArray(tests) || tests.length === 0) return ['"tests" must be a non-empty array'];
  const problems: string[] = [];
  const names = new Set<string>();
  tests.forEach((t: any, i: number) => {
    if (!t || typeof t !== "object") return problems.push(`tests[${i}] is not an object`);
    if (typeof t.name !== "string" || !/^[\w.-]+$/.test(t.name)) {
      problems.push(`tests[${i}] needs a "name" made of letters, digits, ".", "_" or "-" (it names the recording files)`);
    } else if (names.has(t.name)) {
      problems.push(`tests[${i}]: the name "${t.name}" is used twice, so one recording would overwrite the other`);
    } else names.add(t.name);
    if (!Array.isArray(t.steps)) problems.push(`tests[${i}]${typeof t.name === "string" ? ` ("${t.name}")` : ""} needs a "steps" array`);
    for (const key of ["before", "after"]) {
      if (t[key] !== undefined && !Array.isArray(t[key])) problems.push(`tests[${i}]: "${key}" must be an array of steps`);
    }
  });
  return problems;
}

/** Where a run is, as the test loop and the step loop keep it. */
export interface Where {
  /** 1-based index of the current test among those chosen to run; 0 before the first. */
  test: number;
  tests: number;
  title: string;
  /** 1-based index of the current recorded step; 0 before the first. */
  step: number;
  steps: number;
}

/** What the heads-up bar shows. */
export interface Hud {
  test: string;
  title: string;
  step: string;
  /** The whole run's progress, 0 to 1. */
  progress: number;
}

/**
 * The bar's content for a caption. Outside a test (setup, the end) it shows
 * the caption alone; with nothing to say, it hides (null).
 */
export function hudFor(where: Where, text: string): Hud | null {
  if (!where.tests || !(text || where.title)) {
    return text ? { test: "", title: "", step: text, progress: 0 } : null;
  }
  const step = Math.min(where.step, where.steps);
  const done = where.test - 1 + (where.steps ? step / where.steps : 0);
  return {
    test: `Test ${where.test} of ${where.tests}${where.steps ? ` · step ${step}/${where.steps}` : ""}`,
    title: where.title,
    step: text,
    progress: Math.max(0, Math.min(1, done / where.tests)),
  };
}

/**
 * Page script that pauses a person's input while the agent drives the
 * window. The runner's clicks and keys are page script (isTrusted false); a
 * person's are trusted, so only those are dropped. A trusted press inside
 * the element `#__agent_take` hands the window back: the lock lifts and
 * `__agentTakeover` is set (on window and in localStorage, so the runner
 * sees it from any window of the app). Installing it twice is harmless.
 *
 * Not blocked: focus events (the browser marks those trusted even when the
 * runner's own el.focus() causes them), and the OS window controls, which
 * aren't part of the page.
 */
export const LOCKED_EVENTS = [
  "pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "mousemove", "click", "dblclick",
  "auxclick", "contextmenu", "wheel", "touchstart", "touchmove", "touchend", "keydown", "keyup",
  "keypress", "beforeinput", "paste", "cut", "copy", "drop", "dragstart", "dragover",
];

export function lockGuardScript(): string {
  return `if (!window.__agentGuard) {
  window.__agentGuard = true;
  window.__agentLock = true;
  const hit = (e) => { const b = document.getElementById('__agent_take'); if (!b || e.clientX === undefined) return false; const r = b.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
  const stop = (e) => {
    if (!e.isTrusted || !window.__agentLock) return;
    if (e.type === 'pointerdown' && hit(e)) {
      window.__agentLock = false; window.__agentTakeover = true;
      try { localStorage.setItem('__agentTakeover', '1'); } catch {}
      const t = document.getElementById('__agent_take'); if (t) t.textContent = 'Taken over: stopping after this step';
    }
    e.preventDefault(); e.stopImmediatePropagation();
  };
  for (const t of ${JSON.stringify(LOCKED_EVENTS)})
    addEventListener(t, stop, { capture: true, passive: false });
}`;
}
