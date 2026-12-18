# sanity-check

A skill for coding agents: turn a manual test checklist into a clickable page.

![A sanity-check page: a progress strip with one block per test, and sections of tests, some already passed by the agent with evidence attached](docs/screenshot.png)

- The agent writes the checklist (most important tests first), runs what it
  can, and attaches evidence: the HTTP request and response for backend
  tests, a GIF or video with click marks for web and Tauri app tests.
- You get a local page with checkboxes, problem / skip / note buttons and a
  progress bar. Every tick and note saves to `<checklist>.results.md` as you
  go, and **Done** hands your results back to the agent. "Copy results"
  gives a markdown summary for a PR.

## Install

Claude Code:

```
/plugin marketplace add bhdoggett/sanity-check
/plugin install sanity-check@sanity-check
```

Then ask for "a sanity check for this PR", or `/sanity-check`.

Other agents (Codex, Cursor, Gemini CLI, …): clone the repo and point the
agent at `plugins/sanity-check/skills/sanity-check/SKILL.md`, or copy that
folder into wherever your agent loads skills from. `AGENTS.md` says the same
to an agent working in this repo.

Needs Node 22.18 or later. The page has no dependencies. The app runner
(`runner/`) installs Playwright on its first run.

## Personal setup

Machine-specific notes (a spare screen for test windows, a recording hook,
where files go) go in `~/.config/sanity-check/local.md`, outside the repo.
The skill reads it first when it exists.

## Developing

Edits in a clone are live if you add the clone as the marketplace:

```
/plugin marketplace add ~/code/sanity-check
```

Tests: `node --test plugins/sanity-check/skills/sanity-check/page/`.

## License

MIT
