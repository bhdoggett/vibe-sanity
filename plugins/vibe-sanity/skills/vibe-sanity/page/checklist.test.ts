import { test } from "node:test";
import assert from "node:assert/strict";

const assertEquals = (actual: unknown, expected: unknown) => assert.deepEqual(actual, expected);
const assertStringIncludes = (actual: string, expected: string) => assert.ok(actual.includes(expected), `expected to include ${expected}`);
const assertThrows = (fn: () => unknown, _type?: unknown, message?: string) =>
  assert.throws(fn, (e: Error) => !message || e.message.includes(message));
import {
  applyResults,
  countItems,
  coverKey,
  inline,
  itemIndex,
  mediaPaths,
  mediaRoute,
  parseChecklist,
  parsePageState,
  parseResults,
  renderHtml,
  resolvePath,
  slugify,
  summarize,
  summaryMarkdown,
} from "./checklist.ts";

const SAMPLE = `# PR 12 manual tests

Common check: doc saves and reopens.

## 1. Subtitle routes
Watch the Network tab.
- Extract transcript
- Resync with translations
  - timings update on source
  - timings update on translation
- [ ] Remove non-speech
## 2. Upload
* Upload a txt file
  that wraps onto a second line
`;

test("title, intro, sections and notes", () => {
  const list = parseChecklist(SAMPLE);
  assertEquals(list.title, "PR 12 manual tests");
  assertEquals(list.intro, ["Common check: doc saves and reopens."]);
  assertEquals(list.sections.map((s) => s.heading), [
    "1. Subtitle routes",
    "2. Upload",
  ]);
  assertEquals(list.sections[0].notes, ["Watch the Network tab."]);
});

test("nested bullets are the test's steps; task-box prefix and wrapped lines", () => {
  const [subs, upload] = parseChecklist(SAMPLE).sections;
  assertEquals(subs.items.map((i) => i.text), [
    "Extract transcript",
    "Resync with translations",
    "Remove non-speech",
  ]);
  assertEquals(subs.items[1].children.length, 0);
  assertEquals(subs.items[1].steps, ["timings update on source", "timings update on translation"]);
  assertEquals(countItems(subs.items), 3);
  // Deeper bullets are steps of the same test, and a wrapped line continues its step.
  const deep = parseChecklist("# T\n## A\n- t\n  - one\n    - two\n    still two\n- u\n").sections[0].items;
  assertEquals(deep.map((i) => [i.text, i.steps]), [["t", ["one", "two still two"]], ["u", undefined]]);
  assertEquals(
    upload.items[0].text,
    "Upload a txt file that wraps onto a second line",
  );
});

test("bullets before any heading get a default section", () => {
  const list = parseChecklist("- one\n- two\n");
  assertEquals(list.sections[0].heading, "Tests");
  assertEquals(list.sections[0].items.length, 2);
});

test("inline markdown is rendered and html escaped", () => {
  assertEquals(inline("run `a<b> **x**`"), "run <code>a&lt;b&gt; **x**</code>");
  assertEquals(inline("**bold** <i>"), "<strong>bold</strong> &lt;i&gt;");
  assertStringIncludes(inline("[pr](https://x.io/1)"), 'href="https://x.io/1"');
  assertEquals(inline("[bad](javascript:alert(1))").includes("href"), false);
});

test("html has one checkbox per test, none per step, and stable ids", () => {
  const html = renderHtml(parseChecklist(SAMPLE));
  assertEquals(html.match(/<label><input type="checkbox">/g)?.length, 4);
  assertStringIncludes(html, 'id="hide-done" aria-pressed="false"');
  assertStringIncludes(html, 'id="hide-skipped" aria-pressed="false"');
  assertEquals(html.match(/class="skip-toggle"/g)?.length, 4);
  // A filter that is on is tinted and counts what it hides.
  assertStringIncludes(html, 'Hide completed<span class="hidden-count"></span>');
  assertStringIncludes(html, "badge.textContent = hiding[kind] ? String(n) : '';");
  assertStringIncludes(html, "#hide-skipped { --tone: var(--skipped); }");
  assertStringIncludes(html, 'data-id="0.1"');
  assertEquals(html.includes('data-id="0.1.0"'), false);
  assertStringIncludes(html, "<title>PR 12 manual tests</title>");
});

test("results attach to the one item they match", () => {
  const list = parseChecklist(SAMPLE);
  applyResults(list, [
    { match: "extract TRANSCRIPT", status: "pass", note: "via HTTP <ok>" },
    { match: "resync", status: "fail", note: "" },
  ]);
  const html = renderHtml(list);
  assertStringIncludes(html, 'data-agent="pass"');
  assertStringIncludes(html, "Agent: pass</span> via HTTP &lt;ok&gt;");
  assertStringIncludes(html, 'data-agent="fail"');
});

test("ambiguous or missing result matches throw", () => {
  const list = parseChecklist(SAMPLE);
  assertThrows(
    () =>
      applyResults(list, [
        { match: "e", status: "pass", note: "" },
        { match: "nope", status: "pass", note: "" },
      ]),
    Error,
    '"e" matched 4 items; "nope" matched 0 items',
  );
});

test("results carry HTTP evidence and a GIF link", () => {
  const list = parseChecklist(SAMPLE);
  applyResults(list, [
    {
      match: "extract transcript",
      status: "pass",
      note: "",
      evidence: 'POST /subtitles/extract\n200 {"ok":true}',
    },
    {
      match: "upload a txt",
      status: "pass",
      note: "",
      gif: "/Users/me/browser-gifs/upload txt.gif",
    },
  ]);
  const html = renderHtml(list);
  assertStringIncludes(
    html,
    "<pre>POST /subtitles/extract\n200 {&quot;ok&quot;:true}</pre>",
  );
  assertStringIncludes(
    html,
    'href="file:///Users/me/browser-gifs/upload%20txt.gif"',
  );
  assertStringIncludes(
    html,
    'data-agent-gif="/Users/me/browser-gifs/upload txt.gif"',
  );
});

test("evidence paths resolve from home and the results file", () => {
  assertEquals(
    resolvePath("~/browser-gifs/a.gif", "/tmp/run", "/Users/me"),
    "/Users/me/browser-gifs/a.gif",
  );
  assertEquals(resolvePath("a.gif", "/tmp/run", "/Users/me"), "/tmp/run/a.gif");
  assertEquals(resolvePath("/x/a.gif", "/tmp/run", "/Users/me"), "/x/a.gif");
});

test("slugify", () => {
  assertEquals(slugify("PR 1544: manual tests!"), "pr-1544-manual-tests");
  assertEquals(slugify("***"), "checklist");
});

test("itemIndex gives each test the id the page stores it under", () => {
  const list = parseChecklist("# T\n## A\n- one\n  - one a\n- two\n## B\n- three\n");
  assertEquals(itemIndex(list).map((i) => [i.id, i.section, i.text, i.depth]), [
    ["0.0", "A", "one", 0],
    ["0.1", "A", "two", 0],
    ["1.0", "B", "three", 0],
  ]);
});

test("covered is a result status, shown as covered by tests and not ticked", () => {
  const list = parseChecklist("# T\n## A\n- grid arrow opens gear page\n");
  applyResults(list, [{ match: "grid arrow", status: "covered", note: "unit tests" }]);
  const html = renderHtml(list);
  assertStringIncludes(html, "Covered by tests");
  assertStringIncludes(html, 'data-agent="covered"');
  assertEquals(summarize(list, {}).items[0].outcome, "open");
});

test("summarize: saved state wins; with none, Claude's pass is done and skip is skipped", () => {
  const list = parseChecklist("# T\n## A\n- a\n- b\n- c\n- d\n");
  applyResults(list, [
    { match: "a", status: "pass", note: "" },
    { match: "b", status: "skip", note: "" },
  ]);
  const sum = summarize(list, { "0.0": { done: false }, "0.2": { problem: true, note: " icons don't zoom " } });
  assertEquals(sum.items.map((i) => i.outcome), ["open", "skipped", "problem", "open"]);
  assertEquals(sum.items[2].note, "icons don't zoom");
  assertEquals(sum.counts, { done: 0, problem: 1, skipped: 1, open: 2 });
});

test("summaryMarkdown lists problems first, then every test by section", () => {
  const list = parseChecklist("# T\n## A\n- a\n- b\n## B\n- c\n");
  const md = summaryMarkdown(summarize(list, { "0.1": { problem: true, note: "broke\non zoom" }, "1.0": { done: true } }));
  const lines = md.split("\n");
  assertEquals(lines[2], "1 done, 1 problems, 0 skipped, 1 not done yet");
  assertEquals(lines.slice(4, 7), ["### Problems", "- b", "  > broke on zoom"]);
  assertStringIncludes(md, "- [ ] b (problem)");
  assertStringIncludes(md, "### B\n- [x] c");
});

test("renderHtml: every test has a problem button; only the served page saves to the server", () => {
  const list = parseChecklist("# T\n## A\n- a\n");
  const file = renderHtml(list);
  const served = renderHtml(list, { served: true });
  assertStringIncludes(file, 'class="problem-toggle"');
  assertStringIncludes(file, "const SERVED = false;");
  assertEquals(file.includes('id="finish"'), false);
  assertStringIncludes(served, "const SERVED = true;");
  assertStringIncludes(served, "Send to Agent<kbd");
  assertStringIncludes(renderHtml(list, { served: true, agent: "Codex" }), "Send to Codex<kbd");
});

test("renderHtml: a note box marked hidden stays hidden, whatever display it has", () => {
  assertStringIncludes(renderHtml(parseChecklist("# T\n## A\n- a\n")), "textarea.note[hidden] { display: none; }");
});

test("renderHtml: an open covered test shows in the progress bar in the badge's blue", () => {
  const list = parseChecklist("# T\n\n## A\n- grid arrow opens the page\n");
  applyResults(list, [{ match: "grid arrow", status: "covered", note: "unit tests" }]);
  const html = renderHtml(list);
  assertStringIncludes(html, ".strip button.covered {");
  assertStringIncludes(html, ".agent-covered { --tone: var(--covered); }");
  assertStringIncludes(html, "['covered', 'needs_human', 'blocked'].includes(li.dataset.agent) ? 'covered'");
});

test("needs_human and blocked are statuses with their own badges, starting unticked", () => {
  const list = parseChecklist("# T\n\n## A\n- looks right on a phone\n- export to S3\n");
  applyResults(list, [
    { match: "looks right", status: "needs_human", note: "only a person can judge the layout" },
    { match: "export", status: "blocked", note: "no S3 credentials here" },
  ]);
  const html = renderHtml(list);
  assertStringIncludes(html, '<span class="badge">Needs a person</span>');
  assertStringIncludes(html, '<div class="agent agent-blocked"><span class="badge">Agent: blocked</span>');
  assertEquals(summarize(list, {}).counts, { done: 0, problem: 0, skipped: 0, open: 2 });
});

test("a result with a video shows a player, and links the GIF beside it", () => {
  const list = parseChecklist(SAMPLE);
  applyResults(list, [
    { match: "upload a txt", status: "pass", note: "", gif: "/r/upload.gif", video: "/r/upload.mp4" },
  ]);
  const html = renderHtml(list);
  assertStringIncludes(html, '<video controls preload="none" src="file:///r/upload.mp4">');
  assertStringIncludes(html, 'href="file:///r/upload.gif"');
  assertStringIncludes(html, 'data-agent-video="/r/upload.mp4"');
});

test("served, recordings load from the server's numbered media paths, not file://", () => {
  const list = parseChecklist(SAMPLE);
  applyResults(list, [
    { match: "extract transcript", status: "pass", note: "", gif: "/r/a b.gif" },
    { match: "upload a txt", status: "fail", note: "", gif: "/r/c.gif", video: "/r/c.mp4" },
  ]);
  const paths = mediaPaths(list);
  assertEquals(paths, ["/r/a b.gif", "/r/c.gif", "/r/c.mp4"]);
  assertEquals(mediaRoute(paths, "/r/a b.gif"), "/media/0/a%20b.gif");
  const html = renderHtml(list, { served: true, media: (p) => mediaRoute(paths, p) });
  assertStringIncludes(html, 'src="/media/0/a%20b.gif"');
  assertStringIncludes(html, 'src="/media/2/c.mp4"');
  assertEquals(html.includes("file:///r/"), false);
});

test("parseResults checks each entry and defaults the note", () => {
  assertEquals(parseResults([{ match: "a", status: "covered" }]), [{ match: "a", status: "covered", note: "" }]);
  assertThrows(() => parseResults({}), Error, "JSON array");
  assertThrows(() => parseResults([{ match: "a", status: "ok" }]), Error, "Result 0: status");
  assertThrows(() => parseResults([{ match: "", status: "pass" }]), Error, "Result 0: match");
  assertThrows(() => parseResults([{ match: "a", status: "pass", gif: 3 }]), Error, "gif must be text");
});

test("parsePageState accepts the page's state and refuses anything else", () => {
  const state = { "0.0": { done: true, note: "ok" }, "0.1": { problem: true } };
  assertEquals(parsePageState(state), state);
  assertEquals(parsePageState([]), null);
  assertEquals(parsePageState({ "0.0": { done: "yes" } }), null);
  assertEquals(parsePageState({ "0.0": { note: 1 } }), null);
});

test("a test with steps under it gets a fold button; one without does not", () => {
  const html = renderHtml(parseChecklist(SAMPLE));
  assertEquals(html.match(/class="fold"/g)?.length, 1);
  assertStringIncludes(html, '<span class="steps">2 steps</span>');
  assertStringIncludes(renderHtml(parseChecklist("# T\n## A\n- t\n  - one\n")), '<span class="steps">1 step</span>');
});

test("steps are numbered lines that can be marked followed, in step with the test's tick", () => {
  const html = renderHtml(parseChecklist(SAMPLE));
  assertStringIncludes(html, '<ol class="how"><li><button type="button" class="step" aria-pressed="false" aria-label="Step 1 followed">1</button><span>timings update on source</span></li>');
  // The test is ticked exactly when every step is; ticking or unticking the test sets every step.
  assertStringIncludes(html, "if (!st.skipped && !st.problem && all !== !!st.done) mark('done', all);");
  assertStringIncludes(html, "steps: box.checked ? allSteps : []");
  // Hiding done tests hides followed steps too.
  assertStringIncludes(html, "el.classList.toggle('gone', on && hiding.done);");
  assertStringIncludes(html, "ol.how li.gone { display: none; }");
  assertStringIncludes(html, "li.folded > ol.how { display: none; }");
  // The followed steps are saved with the test's state.
  assertEquals(parsePageState({ "0.1": { steps: [0, 1] } }), { "0.1": { steps: [0, 1] } });
  assertEquals(parsePageState({ "0.1": { steps: ["0"] } }), null);
  assertEquals(parsePageState({ "0.1": { steps: [-1] } }), null);
  assertEquals(parsePageState({ m: { done: true, commit: "abc1234" } }), { m: { done: true, commit: "abc1234" } });
  assertEquals(parsePageState({ m: { done: true, commit: "HEAD" } }), null);
});

test("the results name the agent that ran the tests", () => {
  const list = parseChecklist("# T\n## A\n- a\n");
  applyResults(list, [{ match: "a", status: "pass", note: "seen" }]);
  const sum = summarize(list, {}, "Codex");
  assertEquals(sum.agent, "Codex");
  assertEquals(sum.items[0].agent, { status: "pass", note: "seen" });
  assertStringIncludes(summaryMarkdown(sum), "  > Codex (pass): seen");
});

test("copy buttons appear only where the server can copy files", () => {
  const list = parseChecklist(SAMPLE);
  applyResults(list, [{ match: "extract transcript", status: "pass", note: "", gif: "/r/a.gif" }]);
  const paths = mediaPaths(list);
  const media = (p: string) => mediaRoute(paths, p);
  assertStringIncludes(renderHtml(list, { served: true, media, copyFiles: true }), 'class="copy-media"');
  assertEquals(renderHtml(list, { served: true, media, copyFiles: false }).includes('class="copy-media"'), false);
});

test("renderHtml served: a heartbeat, the stopped and stopping banners, and unsaved changes kept for replay", () => {
  const list = parseChecklist("# T\n## A\n- a\n");
  const served = renderHtml(list, { served: true });
  assertStringIncludes(served, "fetch('/ping')");
  assertStringIncludes(served, "20000");
  assertStringIncludes(served, "The server has stopped. Your ticks and notes are kept in this browser. Ask Agent to serve this checklist again, then reload this page to save them.");
  assertStringIncludes(served, "The server stops at ' + ");
  assertStringIncludes(served, "' unless something changes on this page.");
  assertStringIncludes(served, "KEY + ':unsaved'");
  assertStringIncludes(served, "'Restored unsaved changes'");
  // Reset clears the unsaved flag too, so a stopped server's leftovers are not replayed.
  assertStringIncludes(served, "localStorage.removeItem(KEY);\n    localStorage.removeItem(UNSAVED);");
  // A ping or save answered by another checklist's server counts as stopped.
  assertStringIncludes(served, "p.key !== SERVER_KEY");
  assertStringIncludes(served, "r.status === 409");
  assertStringIncludes(served, "'x-vibe-sanity-key': SERVER_KEY");
  assertStringIncludes(served, 'class="banner banner-stopped"');
  assertStringIncludes(served, ".banner-stopped {");
  // A saved page has no server to ping.
  assertEquals(renderHtml(list).includes('id="server-stopped"'), false);
  // Keyed by the checklist's key when it has one, else by the title.
  assertStringIncludes(renderHtml(list), `const KEY = 'vibe-sanity:' + "T";`);
  assertStringIncludes(renderHtml({ ...list, key: "/a/run" }), `const KEY = 'vibe-sanity:' + "/a/run";`);
});

test("parseResults accepts after_release", () => {
  assertEquals(parseResults([{ match: "a", status: "after_release", note: "live only" }])[0].status, "after_release");
});

test("renderHtml: markdown items keep positional ids, and the copied summary indents by depth, not by id", () => {
  const html = renderHtml(parseChecklist("# T\n## A\n- a\n  - a1\n- b\n"));
  assertStringIncludes(html, 'data-id="0.0" data-depth="0"');
  assertStringIncludes(html, 'data-id="0.1" data-depth="0"');
  const nested = renderHtml({ title: "T", intro: [], sections: [{ heading: "A", notes: [], items: [{ text: "a", children: [{ text: "a1", children: [] }] }] }] });
  assertStringIncludes(nested, 'data-id="0.0.0" data-depth="1"');
  assertStringIncludes(html, "const depth = Number(li.dataset.depth);");
  const listed = itemIndex({ title: "T", intro: [], sections: [{ heading: "A", notes: [], items: [{ id: "x", text: "x", children: [] }] }] });
  assertEquals(listed[0].id, "x");
});

test("renderHtml: the banners sit in the header's flow; the saved label can't push Done onto its own row", () => {
  const served = renderHtml(parseChecklist("# T\n## A\n- a\n"), { served: true });
  assert.ok(served.indexOf('id="server-stopped"') > served.indexOf("<header>"), "inside the header");
  assert.ok(served.indexOf('id="server-stopped"') < served.indexOf('<div class="head">'), "above the title");
  assertEquals(/\.banner \{[^}]*position: fixed/.test(served), false);
  assert.match(served, /#saved \{[^}]*text-overflow: ellipsis/);
  // Room for "Saving…", "Saved" and "Not saved", so the dock keeps its width while saving.
  assert.match(served, /#saved \{[^}]*min-width: 9ch/);
});

test("renderHtml: a section's count leaves out unticked after-release checks, as the tally does", () => {
  const served = renderHtml(parseChecklist("# T\n## A\n- a\n"), { served: true });
  assertStringIncludes(served, "const LATER = OPEN + '[data-agent=\"after_release\"]';");
  assertStringIncludes(served, "const all = s.querySelectorAll('li[data-id]').length - s.querySelectorAll(LATER).length;");
});

test("renderHtml: the meta line sits above the title, escaped; none without one", () => {
  const list = { ...parseChecklist("# Lock toggle\n## A\n- a\n"), meta: ["vibe-sanity", "PR 12", "<b>"] };
  assertStringIncludes(renderHtml(list), '<p class="meta">vibe-sanity<span aria-hidden="true"> / </span>PR 12<span aria-hidden="true"> / </span>&lt;b&gt;</p>');
  assertEquals(renderHtml(parseChecklist("# T\n## A\n- a\n")).includes('class="meta"'), false);
});

test("a saved page's dock is marked static and hides where its key hints do; key hints keep their space", () => {
  const list = parseChecklist("# T\n## A\n- a\n");
  assertStringIncludes(renderHtml(list), '<footer class="dock static">');
  assertStringIncludes(renderHtml(list, { served: true }), '<footer class="dock">');
  assertStringIncludes(renderHtml(list), "@media (max-width: 600px), (hover: none) { .dock.static { display: none; } }");
  // Hidden, not absent, off the current test: a first click doesn't move the buttons under the pointer.
  assert.match(renderHtml(list), /\.actions button\[data-key\]::after \{[^}]*visibility: hidden;/);
  assertStringIncludes(renderHtml(list), "li.current > .row .actions button[data-key]::after { visibility: visible; }");
});

test("renderHtml shows the promote group with unticked boxes", () => {
  const list = parseChecklist("# T\n## A\n- a\n");
  const html = renderHtml({ ...list, promote: [{ id: "x", text: "Sign in `works`", area: "Log<in", reason: "used by everyone" }] }, { served: true });
  assertStringIncludes(html, "Promote to master checklist <span class=\"count\">1</span>");
  assert.match(html, /<li data-promote="x">\s*<label><input type="checkbox">/);
  assertStringIncludes(html, "Sign in <code>works</code>");
  assertStringIncludes(html, "used by everyone");
  assertStringIncludes(html, "Log&lt;in");
  assert.ok(html.indexOf('data-promote="x"') > html.indexOf("</section>"), "after the sections");
  for (const none of [list, { ...list, promote: [] }]) {
    assertEquals(renderHtml(none).includes('<details class="promote"'), false);
  }
});

test("parsePageState accepts promotion ticks", () => {
  assert.ok(parsePageState({ "promote:x": { done: true } }));
});

test("plainSteps renders steps the page cannot tick, and the not-covered label can be set", () => {
  const list = parseChecklist("# T\n## A\n- t\n  - one `x`\n");
  const html = renderHtml({ ...list, plainSteps: true, notCovered: ["Cron"], notCoveredLabel: "Not covered (no check yet)" });
  assertStringIncludes(html, '<ol class="plain-steps"><li>one <code>x</code></li></ol>');
  assert.ok(!html.includes('<ol class="how">') && !html.includes('class="step"'));
  assertStringIncludes(html, '<summary>Not covered (no check yet) <span class="count">1</span></summary>');
});

test("the list badge has its own class, so the agent's status badge keeps its look", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./page.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /^\.badge\s*\{/m);
  assert.match(css, /^\.list-badge\s*\{/m);
});

test("Not covered entries get a cover toggle only on a page that can hand them over", () => {
  const list = { ...parseChecklist("# T\n## A\n- a\n"), notCovered: ["Dark `theme`", "Narrow <b>"] };
  const html = renderHtml({ ...list, coverable: true }, { served: true });
  assertEquals(html.match(/<li data-cover="cover:[0-9a-f]{16}"/g)?.length, 2);
  assertStringIncludes(html, `data-cover="${coverKey("Narrow <b>")}"`);
  assertStringIncludes(html, ">Cover this</button>");
  assertStringIncludes(html, "Dark <code>theme</code>");
  assertStringIncludes(html, "Narrow &lt;b&gt;");
  assertEquals(renderHtml(list, { served: true }).includes('<li data-cover='), false);
});

test("a rule as tall as the check's text sets its actions apart, except on a phone, where they go below it", () => {
  const html = renderHtml(parseChecklist("# T\n## A\n- a\n"));
  assert.match(html, /\.actions \{[^}]*align-self: stretch;[^}]*border-left: 1px solid var\(--line\);/);
  assert.match(html, /\.actions \{ display: none; [^}]*border-left: 0;/);
});
