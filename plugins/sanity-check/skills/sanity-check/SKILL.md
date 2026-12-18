---
name: sanity-check
description: Turn a manual test checklist into a clickable HTML page, with the tests the agent ran itself already marked pass/fail and backed by evidence (HTTP request/response for backend tests, a GIF or video recording for browser tests and Tauri desktop apps). Use in any repo when the user asks for manual tests, a sanity check, a test plan for a PR or feature, "what should I test", or asks you to test a feature and show what it did.
---

# Sanity check

Renders a markdown checklist as an HTML page with checkboxes, problem, skip
and note buttons, a progress bar and "Copy results" (markdown for a PR,
problems first). Tests you ran show a badge ("Claude: pass|fail|skip" or
"Covered by tests"), your note, and the evidence.

Paths below are relative to this skill's folder (the folder holding this
file); call it `$SKILL`. It needs Node 22.18 or later, which runs `.ts` files
directly. Nothing to install for the page; the app runner installs its own
packages on first use.

**Personal setup:** if `~/.config/sanity-check/local.md` exists, read it
first. It holds this machine's own notes (a spare screen for test windows, a
recording hook, where files go) and wins over the defaults here.

**Serve it by default** (step 3). The page then saves every tick, problem and
note to `<checklist>.results.json` and `.results.md` beside the checklist as
the person works, and their "Done — send to Claude" button ends the command,
so you are told when they finish and read their results from the file. No
copy and paste. Render a static page only when they want a file to keep or
send.

## 1. Write the checklist

Save as `~/Downloads/<slug>.md` (or next to where the page should land):

```markdown
# Feature X — manual tests

One-line intro: what changed, what setup is needed.

## 1. Backend
Plain line = note above this section's tests.
- Lock route returns 200 and persists `locked: false`
  - nested step = nested checkbox
## 2. Editor
- Lock toggle turns off and stays off after reload
```

H1 = title, H2 = section, `- ` = test. Inline `code`, **bold**, [links](url) render.

Write each test as what the person does and what they should **see**, in
words for someone who has not read the code: "Paste ' Kick ' into channel 1,
save, and the gear page shows 'Kick' with no spaces", not "the saved gear's
page shows the names, trimmed". One check per bullet. Say where to find the
thing (which menu, which window). If a check needs setup, put it in the
section's plain-line note.

**Order by importance, most important first.** The page shows tests in the
order written, and people often stop partway, so the first sections should
be the checks that matter most:
1. The core of the change: the main thing it lets people do.
2. What automated tests can't see: layout, sizing, scrolling, real
   files/windows/devices, anything only the running app shows.
3. Side effects on other parts of the app: shared code that changed elsewhere.
4. Paths that cross a boundary: pop-out windows, sync, export, API clients.
5. Details and polish: hints, tooltips, tips, empty states.

Put the general setup in the first section's note. Say in the intro that
tests run most important first. Don't group by screen when that would push
an important check down the page.

## 2. Run what you can, record evidence

Run the tests you can before handing the page over. Never mark a test pass
without having seen it pass.

- **Backend / API:** hit it over HTTP (curl or the project's client). Put the
  request and the decisive part of the response in `evidence`. Read the value
  back, do not trust the status code alone.
- **Web frontend:** drive it with the runner (read `$SKILL/runner/README.md`):
  a spec with `"url"` starts its own browser through Playwright and records
  each test with the click marks, and the spec can be run again after a fix.
  It runs headless, so it needs no screen. Use a browser tool of your own
  (Claude in Chrome, for one) only when the test needs the person's own
  browser: their logins, extensions, real data. Record one GIF per test, with
  click marks on, and put its path in `gif`.
- **Tauri desktop app:** drive the real app with the runner (read
  `$SKILL/runner/README.md` first). If the repo has no `tauri:dev:mcp` script
  yet, add the bridge with `node $SKILL/runner/setup.ts <repo> --check` on its
  own branch (ask first: it edits Cargo.toml, the Rust entry and
  package.json). Start the bridge build with `npm run tauri:dev:mcp`, in the
  background; it has its own app id and data folder. Its window opens on the
  person's screen; if the personal setup names a spare screen, move it there.
  Write a spec of tests with steps and run
  `node $SKILL/runner/run.mjs <spec.json> --out ~/test-recordings/<slug>`.
  You get a GIF, an MP4 and a `results.json` (with `gif`, `video` and
  step-by-step evidence) per test. Iterate on the spec with `--only <test>`
  until a failure is the app's and not the spec's. Look at a frame of each
  recording before you trust a pass.
- Merge app-run results with unit-test results:
  `node $SKILL/runner/merge-results.mjs <checklist.md> <merged.json> <covered.json> <app-results.json>`,
  and serve with the merged file. Keep the spec beside the checklist
  (`<slug>.spec.json`) so the run can be repeated after a fix.
- **Automated tests only** (unit tests, jsdom, mocks): status `covered`, not
  `pass`. It shows "Covered by tests" and starts unticked, so the person still
  checks it in the real app. Name the tests in `evidence`. `pass` means you
  saw it work in the running app.
- **A frontend `pass` needs a recording** (`gif` or `video`) that shows where
  each click lands. The runner draws this itself (cursor, outlined target,
  tagged action, ring at the press). Without one the most it can be is
  `covered`.
- A fail found this way may be the checklist's, not the app's. Read the code
  before calling it a bug, and say which it is in the note.
- `fail` starts the item marked as a problem for the person to confirm.
- Tests you could not run: leave them out of the results, or mark `skip` with
  the reason.

Results file (JSON array), e.g. `~/Downloads/<slug>-agent-results.json`:

```json
[
  {"match": "lock route returns 200", "status": "pass", "note": "read back locked:false",
   "evidence": "POST /document/lock {\"id\":\"e2e_1\",\"locked\":false}\n200 {\"locked\":false}"},
  {"match": "lock toggle turns off", "status": "pass", "note": "toggled, reloaded",
   "gif": "~/test-recordings/lock/lock-toggle-off.gif"}
]
```

- `match`: case-insensitive text found in exactly **one** item; ambiguous or
  missing matches fail the render.
- `status`: `pass` (seen working; starts ticked), `fail` (starts as a
  problem), `skip` (starts skipped), `covered` (automated tests only; starts
  unticked).
- `gif` / `video` (mp4): `~` and paths relative to the results file resolve;
  a missing file fails the render rather than leaving a dead link. With a
  video the page shows a player, with the GIF linked beside it. The served
  page streams them from its own `/media/` paths. On macOS each recording
  has a **copy** button that puts the file itself on the clipboard, so it
  pastes into Slack or a PR comment as an upload.

## 3. Serve (default) or render

Serve in the background, output to a log file. The command exits when the
person presses Done (or after `--timeout-hours`, default 12):

```bash
node $SKILL/page/cli.ts serve <checklist.md> --results <results.json> --agent <your name> > <log> 2>&1
```

It opens the page and logs `Serving … at http://127.0.0.1:<port>/`. Give the
person that URL. When it exits, read `<checklist>.results.md` (problems
first, then every test with its note). `<checklist>.results.json` has the
same as data (`agent`, `counts`, `items[].outcome`: done, problem, skipped or open, and `items[].agent` for your own result).
The files update as they work, so you can read them before Done if asked.
Serving the same checklist again carries their earlier answers on.

Static file instead (no saving back to you):

```bash
node $SKILL/page/cli.ts render <checklist.md> --results <results.json> --agent <your name> [--output <path.html>]
```

Default output `~/Downloads/<title slug>.html`. `--no-open` on either skips
opening the browser. Pass `--agent <your name>` (Claude, Codex, Gemini, …):
it names you on the badges and the Done button. Without it, the page says
Claude under Claude Code and "Agent" anywhere else.

On the page, each block of the progress strip is one test: clicking it opens
that test's section and scrolls to it. Sections and tests with steps fold.

Give the person the URL (served) or HTML path, and a one-line tally (ran N: X
pass, Y fail, Z covered by tests; M left for them). After Done, report their
problems first, each with its note, then what they skipped. Recordings are
files on this machine, so the page works here only; for a PR, "Copy results"
lists the recording paths.
