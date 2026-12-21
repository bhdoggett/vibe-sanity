# Checklist test runner

Runs checklist tests in a real app and records each as a GIF and an MP4, then
writes a results file for the vibe-sanity page. One spec format, two kinds
of app:

- **Tauri app:** through `tauri-plugin-mcp-bridge` (hypothesi, 0.13.x),
  in-process, over the bridge's WebSocket on 127.0.0.1:9223. The app needs the
  bridge built in once (see below).
- **Web app:** a spec with `"url"` (or `--url`) starts its own browser through
  Playwright (Chromium by default; `"browser": "webkit"` or `"firefox"`), so it
  has its own profile: no cookies or logins from your own browser. Headless
  unless `--headed` or `"headed": true`. `"viewport": {"width", "height"}`.
- **Keeping the browser off your screen (macOS):** `--display other` (or `"display":
  "other"`) opens the Chromium window, headed, on the first screen that is not
  the main one; `--display <name>` picks a screen by (part of) its name, and
  `--window-position x,y` places it exactly (top left of the main screen is
  0,0).

```
node run.mjs <spec.json> [--out <dir>] [--only a,b] [--port 9223] [--url <web app>] [--headed] [--no-lock] [--results <file>]
node merge-results.mjs <checklist.md> <out.json> <unit-results.json> <app-results.json>
node setup.ts <repo> [--upgrade-tauri] [--check]   # once per Tauri repo
```

The steps, the marks in the recording and the evidence are the same for both:
every action is page script, and only running it, the screenshots and the
window list go through the driver. In a browser, windows are tabs: the first is
`main`, and tabs it opens are `page-2` and on; `newWindow`/`window` match on
the label or the tab's address. `goto: "path"` loads a page (relative to the
one showing) in either kind of app.

Packages install on first use (`npm ci` in `~/.cache/vibe-sanity/runner-<lock
hash>/`, or `$VIBE_SANITY_CACHE`, never in the plugin's own folder; then the
Playwright browser the spec asks for), so the first run takes a minute longer.
A clone with its own `runner/node_modules` uses those instead.

Needs **ffmpeg** on PATH to encode the recordings; without it the runner stops
before starting, rather than passing tests with no recording.

Output: `<test>.gif`, `<test>.mp4` and `results.json`. In a vibe-sanity run,
pass `--out <run>/evidence/runner` and then `cli.ts import <run>
<run>/evidence/runner/results.json`. Without `--out` it goes to
`~/test-recordings/<spec name>_<time>/`. The exit code is 1 if any test failed,
2 for a bad spec or a missing ffmpeg.

## Adding the bridge to a Tauri app

Once per repo, on its own branch:

```
node <this folder>/setup.ts <repo> [--upgrade-tauri] [--check] [--dry-run]
```

It finds `tauri.conf.json`, then adds, skipping anything already there:
- `tauri-plugin-mcp-bridge` (=0.13.3) as an optional dependency, and a cargo
  feature `mcp-bridge`;
- the plugin registration, in place of `Builder::default()`, only under
  `debug_assertions` and the feature, bound to 127.0.0.1. Its permission
  (`src-tauri/dev/mcp-bridge.json`) is added at runtime by a tiny plugin's
  setup, so a release build never names it and the app's own `.setup` is left
  alone;
- `src-tauri/dev/tauri.mcp.conf.json`: the app id plus `.agent-test` (its own
  data folder) and a dev port 10 above the app's (`--port` to choose), on
  127.0.0.1;
- `npm run tauri:dev:mcp`.

The plugin needs tauri 2.12.2 or later. On an older app the script stops and
says so; `--upgrade-tauri` moves tauri to ~2.12.7 and `@tauri-apps/api` and
`cli` with it, then updates the locks. That upgrade, unlike the rest, changes
release builds too (Cargo resolves optional dependencies), so run the app's
tests after it. `--check` runs `cargo check --features mcp-bridge`.
`--bridge-port` sets the bridge's first port (default 9223, the next free one
is taken) for running two apps at once; pass the same to `run.mjs --port`.

Nothing here ships: a release is never a debug build.

## The app has to be running with the bridge

The app must be a debug build that has the plugin registered: after
`setup.ts`, `npm run tauri:dev:mcp`. That build uses its own app id, so it has
fresh app data, and its own dev port (10 above the app's), so the person's own
dev app is left alone.
The first build takes a few minutes. Wait for
`[MCP][PLUGIN][INFO] ... initialized ... on 127.0.0.1:9223` in its log.

For another Tauri app, add the plugin the same way: a cargo feature, only under
`debug_assertions`, with `bind_address("127.0.0.1")`. The bridge's socket has no
authentication.

## Spec

```json
{
  "name": "gear-mini-grid",
  "fps": 5, "hold": 450,
  "setup":      [ ...steps run once, not recorded... ],
  "beforeEach": [ ...steps before every test, failures ignored: put the app back (Escape, ...)... ],
  "tests": [
    {
      "name": "patch-one-square",               // file names
      "match": "Click the square for",          // text in exactly one checklist item; null = helper
      "title": "shown in the final caption",
      "note": "result note on a pass",
      "explain": "added to the note either way, e.g. a finding from the code",
      "before": [ ...not recorded; if it fails the test is a skip... ],
      "steps":  [ ...recorded... ],
      "after":  [ ...tidy up, not recorded, failures ignored... ]
    }
  ]
}
```

### Steps

Every step can have `say` (its caption in the recording), `optional: true` (a
failure is logged, not fatal), `when` (JS; skip the step when it is false),
`timeout` (ms, default 5000) and `hold` (ms to pause after it, for the recording).

Targets, used by click and the other actions below:
- `"text"`: the visible text, aria-label, title or placeholder. An exact match
  wins over a partial one, and the innermost element wins.
- `{css}`, `{text}`, `{xpath}`, `{el: "<JS returning an element>"}` or `{x, y}`.
- Each can take `nth`, and `within` (CSS of a container). `dx`/`dy` offset the point.

More than one match without `nth` is an error that lists the matches. A target
that is off screen, or covered by a sticky header, is scrolled into view. If it
is still covered after that, the step fails rather than clicking whatever is on
top.

| step | does |
|---|---|
| `click`, `doubleClick`, `rightClick`, `hover` | real pointer and mouse events at the target's centre. Down and up are separate turns, so React redraws between them. `modifiers: ["Shift"]` |
| `drag: {from, to, steps}` | pointerdown, then moves, then up |
| `type: {into, text, clear}` | through the native value setter plus input events, so React-controlled fields keep up |
| `key: "Escape"`, `"Meta+z"` | keydown and keyup on the focused element. **Native menu accelerators (Cmd+Z, Cmd+W) are not reached** |
| `wait: target` | until it exists |
| `expect: {...}` | retried until true or timeout: `{css, count}`, `{css\|text, absent}`, `{css, contains}`, `{css, attr, equals}`, `{js, equals\|truthy\|atLeast\|equalsVar}` |
| `js: "..."` | runs it; with `save: "name"` the value is kept for `expect.equalsVar` in any window |
| `scrollUntil: {within, find, dy, dx, max}` | for virtualised lists: scroll the container until the `find` JS is truthy |
| `repeat: step, until, max, gap` | do a step again until the `until` JS is true (e.g. Next tip) |
| `newWindow: true` or `"text"` | wait for a window that was not there when the test started (with text: whose label holds it, e.g. `"gear"`, `"routing"`), and act in it |
| `window: "main"` or `{match: "routing"}` | act in that window: main, an exact label, or the one window whose label holds the text |
| `windows: true` | log the window labels |
| `goto: "path"` | load a page, relative to the one showing (works in `setup` and `beforeEach` too) |
| `pause: ms` | wait |

### Evidence the runner adds

- Each step's result and timing, in `evidence`.
- Anything the main window logs to `console.error`, plus uncaught errors and
  unhandled rejections during the test.
- The recording: PNG frames at about 5 fps, taken in-process (about 190 ms a
  frame), encoded with ffmpeg at their real timing into a palette GIF and an
  MP4. A caption at the bottom left says what each step does.
- Where the agent acts, drawn so a viewer can't miss it: an arrow cursor glides
  to each target, a red outline goes round the target with a tag saying what is
  about to happen ("click", "double-click", "drag from here", "type “…”",
  "key ⌘z"), and a red ring marks where the press landed. A drag draws a dashed
  path as it goes and outlines the drop target. The marks stay until the next
  pointer step, so frames between steps still show the last click. The pause
  before acting is `spec.aim` ms (default 380).
- All of it uses `pointer-events: none` and ids starting `__agent_`, which the
  runner's own searches and expects skip. Nothing animates by itself (WebKit
  pauses animations in a window that is off screen); the runner moves each mark
  a step at a time.

## While it runs

- **A heads-up bar** at the top of the window says which test (3 of 8), which
  step (2/4) and what it is doing, with a progress line. It moves to the
  bottom when the target is near the top. Everything but the target dims, and
  each test ends with a pass or fail card in the middle (`"resultHold"` ms,
  default 900, so the recording catches it).
- **Your input is paused** while the window is on your screen (a Tauri app,
  or a browser with `--headed`, `--display` or `--window-position`): clicks,
  keys, scrolling and typing you do in the window are dropped, so a stray
  click can't spoil a test. The runner's own actions are page script and
  still go through. The window's close, minimise and move buttons still work.
- **"Agent is testing — click here to take over"**, in a corner, gives the
  window back: the runner stops after the current step, marks that test
  `skip` ("the person took over") and the tests after it too, and writes
  the results. `--no-lock` (or `"lock": false`) leaves your input alone.
- A headless run has no lock and no corner: nobody can touch its window.

## Writing a spec: lessons

- Start each test from a known page, e.g. go to some other item and then come
  back. Folds and scroll positions otherwise carry over from the test before.
- Give each test `after` steps that undo what it changed (a rename, a patch), or
  the next test's selectors stop matching.
- Grids that draw only what is in view: find and act in one step
  (`click: {el: ...}`). An element found in one step can be unmounted by the
  next.
- Never `pass` from a synthetic key for something the native menu owns. Check
  the code, and say so in `explain`.
- A link followed in a pop-out moves that pop-out to the link, unless another
  pop-out already shows it. Set the windows up for the case the checklist means.
- Look at a frame or two. `ffmpeg -ss 5 -i x.mp4 -frames:v 1 f.png`, then Read it.
