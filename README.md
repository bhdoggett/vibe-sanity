# vibe-sanity

Coding agents say "tested" when the work is partly tested, or not at all, and
a reviewer can't tell which parts were checked, how, or what was skipped.
vibe-sanity is the last step before a PR merges: it makes the agent prove each
check with evidence, and says plainly what nobody checked.

![A vibe-sanity page: a progress strip with one block per check, failed and passed checks with their evidence, checks that need a person, and the list of what was not covered](docs/screenshot.png)

## How it works

1. **The work is done.** The implementing agent starts a run and writes a
   short "how to run" note.
2. **A reviewer** agent with fresh context (the diff, the PR description, the
   issue, not the implementer's chat) writes a checklist as an adversarial
   review, ranked by risk. The top 5 to 12 become checks, the rest are listed
   as **Not covered**, and bugs it spots by reading the code go in as
   **Found in review**, failed. It also says if the PR could reach its goal
   in a simpler way.
3. **A verifier** agent runs each check like a manual tester: HTTP calls,
   commands, recordings of the web or desktop app. It records evidence and
   sets statuses, can't edit the list or fix code, and can add **Found while
   verifying** items. The implementer fixes failures; the verifier rechecks.
4. **You** open a local page, tick what only a person can judge, and press
   **Done**. Your tick counts as evidence. A run keeps the same URL each time
   it is served; the page warns before the server stops, and keeps your ticks
   in the browser if it has, to save when you serve it again.
5. **The report:** one page, readable in a minute. Failed first, then what
   needs a person, what passed and with what evidence, what wasn't covered,
   what was skipped.

The tool enforces the rules, not the prompt: `pass` or `fail` without
evidence is refused, a UI pass needs a recording, evidence files must sit in
the run folder and match their sha256, and evidence from an older commit or
with uncommitted changes is marked. Agents without sub-agents run the roles
as separate steps, and the report says the review wasn't independent.

![Demo: opening the evidence for an API check and a "Found in review" bug, ticking a check only a person can judge, marking a problem with a note, and pressing Done](docs/demo.gif)

## Example report

```markdown
## Lock toggle — PR 12

**2 failed · 1 need a person · 3 passed · 0 skipped** · 2 not covered · 2 decided by a person

Run on `0eabaa1` (branch `feat/lock`). Reviewer and verifier ran as separate agents.

### Failed (2)

- **Found in review:** Unlocking a document with no owner does not crash the route
  _verifier: fail; evidence: code_
  TypeError: Cannot read properties of null (reading 'id')
- Export of a locked doc to S3 still works
  _person: problem; verifier: blocked_
  no S3 credentials in this environment
  > Person: export button greyed out

### Needs a person (1)

- Lock reducer handles unlock
  _covered by automated tests only; evidence: test_

### Passed (3)

- `POST /document/lock` with `locked:false` returns 200 and reading the doc back shows `locked: false`
  _pass; evidence: command_
- Turning the lock toggle off in the editor keeps it off after a reload
  _pass; evidence: recording_
- Lock toggle fits on a 390px phone screen without wrapping
  _person: checked; verifier: needs a person_

### Not covered (lower risk) (2)

- Lock icon tooltip wording
- Keyboard shortcut for lock (unchanged code path)

### Skipped (0)

_None._
```

## What it can test

- **HTTP backends:** requests and responses, read back, captured as command
  output.
- **Web apps:** through Playwright, in its own headless Chromium with a fresh
  profile (no logins from your browser). The verifier starts the dev server
  itself. Each check is recorded as a GIF and MP4 with the clicks marked.
- **Tauri desktop apps:** through a debug-only bridge that `runner/setup.ts`
  adds to the app on its own branch (it edits Cargo.toml, the Rust entry and
  package.json; nothing ships in a release build).
- **Anything with a command:** test suites, CLIs, scripts, through
  `cli.ts run -- <command>`.
- **Not yet:** Electron, native desktop and mobile apps. Those checks end up
  as `needs_human` or `blocked`, and the report says so.

## Install

Needs **Node 22.18 or later** and, for recordings, **ffmpeg**
(`brew install ffmpeg`, `sudo apt install ffmpeg`, `winget install ffmpeg`).
The page and the commands have no dependencies. The app runner installs
Playwright and a browser into `~/.cache/vibe-sanity` on its first run
(`VIBE_SANITY_CACHE` moves it).

Claude Code:

```
/plugin marketplace add bhdoggett/vibe-sanity
/plugin install vibe-sanity@vibe-sanity
```

Then, when a PR's work is done, ask for "a sanity check before merging", or
run `/vibe-sanity:vibe-sanity`. To start a checklist for the whole app, ask
for "a master checklist for this app" (see [Master checklist](#master-checklist)).

Other agents (Codex, Cursor, Gemini CLI, …): clone the repo and point the
agent at `plugins/vibe-sanity/skills/vibe-sanity/SKILL.md`, or copy that
folder to wherever your agent loads skills from. `AGENTS.md` says the same
to an agent working in this repo.

## Where runs live

`.vibe-sanity/runs/<branch>-<sha>/` in your repo: `run.json` (the single
source of truth, with a `schema_version`), `evidence/`, the person's
`page-state.json` and `report.md`. The folder ignores itself in git. To put
a report on the PR, `cli.ts share <run>` posts one comment through `gh` and
updates it on later shares; recordings are uploaded only with
`--upload-evidence`, never for a fork's PR, and from a public repo only with
`--public` as well.

Runs with recordings take about 15 MB each, and nothing deletes them on its
own. `cli.ts clean --dry-run` lists what can go, with sizes; without
`--dry-run` it deletes. It takes run folders in this worktree and saved runs
(see below) not used for 30 days (`--days`). It keeps each branch's newest
run, a run being served, the 20 newest saved runs (`--keep`), saved PR runs
whose work is not in the last tag (the next release may need them), and
those an existing release run was started from. Work that was squashed or
rebased on the way in is recognised by its changes. When that can't be told
for sure (the same lines were edited again later, or git is older than 2.38),
the run stays. Git drops a deleted branch's commits after some weeks, and then
nothing shows whether the work shipped: `clean` keeps those runs and says how
many, and `--gone` deletes them too.

## Release runs

`cli.ts init --since <ref>` starts a run for a release: it reuses the checks
saved from the PRs merged since `<ref>`. A check that passed on an earlier PR
(or was covered by its tests) and whose files haven't changed since comes in
as "carried over". Everything else runs again, and a check only you ticked
comes back for you to tick again. So does a check you marked as a problem,
unless a later run of that PR passed it. Saved runs live outside your repo, in
`~/.local/share/vibe-sanity` (`$VIBE_SANITY_DATA` or `$XDG_DATA_HOME` move
it); nothing is added to your repo. GitHub PRs are found through `gh`. For
Bitbucket Cloud, set your email in `VIBE_SANITY_BITBUCKET_EMAIL`,
`BITBUCKET_EMAIL` or `BB_EMAIL`, and an API token (read access to pull
requests and repositories only) in `VIBE_SANITY_BITBUCKET_TOKEN`,
`BITBUCKET_API_TOKEN` or the macOS keychain item `bitbucket-api-token`.

Checks that can only run once the release is public (auto-update from the
last version, public download links, store listings) get the status
`after_release`. They are listed apart, outside the go/no-go; after
publishing, serve the run again, tick them, and run `report`.

## Master checklist

A run checks one change. A master checklist is one curated list for the whole
app, so a major deploy also catches what broke without anyone touching it. It
is a JSON file, `vibe-sanity.master.json`, usually at the root of the app's
main repo, and it can cover several repos.

**Start one** by asking your agent for "a master checklist for this app"
(name the other repos and where they are checked out, if the app has more
than one). A fresh agent reads the code and drafts the list; the page opens
with every check ticked, you untick what to drop, and only then is the file
saved. Commit it so the team shares it, or keep it anywhere: other repos and
machines find it with `master link`.

**Use it** before a major deploy. When the file exists, the agent asks you
each time whether to run it too. On yes, its checks join the same run, page
and report as the PR's own, and always run fresh: nothing passed earlier
counts. A master check passes only when every repo it uses is checked out,
clean and unchanged since it was recorded.

**Grow it** from PR runs: the reviewer offers checks of major functions under
"Promote to master checklist" on the page, and only the ones you tick are
added, each with the date, the PR it came from and why. You can also add one
by hand (`master add ... --why "<reason>"`) or edit the file.

**See it** as a page with `master render --html`: a "Master sanity checklist"
badge, when the file last changed, the number of checks, and under each check
when it was added, from where and why. Write your team's own text at the top
of that page (when you run it, who to ask, test logins) as an `intro` list of
paragraphs in the file:

```json
{
  "schema_version": 1,
  "app": "Crumb",
  "intro": ["Run before every Friday deploy.", "Test logins: team vault, **Crumb staging**."],
  "repos": [{ "name": "web", "remote": "git@github.com:acme/crumb-web.git" }],
  "areas": [
    {
      "heading": "Ordering",
      "items": [
        {
          "id": "checkout-test-card",
          "text": "An order paid with the test card is charged once and shows as Confirmed",
          "steps": ["Add two items to the cart", "Pay with the test card", "Open My orders"],
          "surface": "ui",
          "risk": "high",
          "added": { "on": "2026-12-28", "from": "web-gift-cards-a1b2c3d", "pr": 42, "why": "Gift cards are now a core way to pay" }
        }
      ]
    }
  ]
}
```

`master list`, `master validate` and `master render` (markdown) work on it
from the command line too.

## Trust limits and privacy

- The tool checks that evidence exists, is the right kind, and hasn't changed
  since it was recorded. It can't prove the evidence shows what the agent
  says it shows. Separate roles, recordings with marked clicks and your own
  ticks make faking harder, not impossible.
- Your ticks are saved in the run folder's `page-state.json`, which an agent
  with a shell can also write. A report trusts that file, so "decided by a
  person" is only as safe as the agent you ran. Ticks are never carried into
  a release run.
- Command output, HTTP evidence and notes are scanned for common secrets
  (auth headers, cookies, tokens, keys, passwords) and redacted before they
  are saved. Recordings and screenshots can't be redacted: use test accounts
  and test data.
- The local page's server listens on 127.0.0.1 only, and refuses requests
  from other websites (it checks Host and Origin).

## Related tools

- [ProofShot](https://github.com/AmElmo/proofshot) records an agent's browser
  session and posts the proof to the PR. vibe-sanity overlaps on recordings
  and PR comments, and adds the independent reviewer, the enforced evidence
  rules, and the list of what wasn't checked.

## Personal setup

Machine-specific notes (a spare screen for test windows, a recording hook)
go in `~/.config/vibe-sanity/local.md`, outside the repo. The skill reads it
first when it exists.

## Developing

To try a clone, add it as the marketplace and install from it:

```
/plugin marketplace add ~/code/vibe-sanity
/plugin install vibe-sanity@vibe-sanity
```

Installing copies the plugin into Claude Code's plugin cache, so after an edit
run `/plugin marketplace update vibe-sanity` and reinstall (or bump the
version in `plugin.json`) to pick it up.

Tests: `node --test 'plugins/vibe-sanity/skills/vibe-sanity/*/*.test.ts'`.
Design: [docs/design.md](docs/design.md).

## License

MIT
