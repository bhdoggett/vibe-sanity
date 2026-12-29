---
name: vibe-sanity
description: Verify a finished change before it merges. A fresh-context reviewer writes a risk-ranked checklist of what could be broken, a separate verifier runs it and records evidence (HTTP exchanges, command output, recordings of web and Tauri apps), and the person ticks the rest on a local page. The tool rejects any pass or fail without evidence and reports what was not checked. Use when the work on a PR or branch is done and the user asks for a sanity check, manual tests, a test plan, "what should I test", or to verify or prove the change works before merging. Also use when the user asks for a master checklist (a curated pre-deploy list of the whole app's major functions): to start one, add to it, show it, or run it before a major deploy.
---

# Vibe sanity

The last step before a PR merges. The work is done; now prove it works, and
say plainly what nobody checked.

Three roles, never the same context for the first two and the implementer:

1. **Reviewer** (fresh context) reads the change and writes the checklist,
   ranked by risk, as an adversarial review.
2. **Verifier** (fresh context) runs the checklist and records evidence.
3. **Person** ticks what only a person can judge, on a local page, and
   presses Done.

You are the **implementer**: you did the work, so you neither write nor grade
the checklist. You start the other two, fix what they find, and hand over the
report.

Paths below are relative to this skill's folder (the folder holding this
file); call it `$SKILL`. Every command is plain Node 22.18 or later, which
runs `.ts` directly; nothing to install for the page and the commands. The
app runner installs its own packages on first use and needs **ffmpeg** for
recordings.

`$CLI` below means `node $SKILL/page/cli.ts`.

**Personal setup:** if `~/.config/vibe-sanity/local.md` exists, read it first.
It holds this machine's own notes (a spare screen for test windows, a
recording hook) and wins over the defaults here.

## 1. Prepare (implementer)

1. Commit the work, or know that you haven't: a run records the commit and
   whether the tree was dirty, and the report says so.
2. Run `$CLI master find`. If it prints a path, ask the person, every time:
   "Run the master checklist too? It has N checks, in <path>." Never assume an
   answer. Ask before `init`, for release runs too. See "Master checklist".
3. Start the run in the repo: `$CLI init --title "<PR title>"`, with
   `--master` added if they said yes. It prints the run folder,
   `.vibe-sanity/runs/<branch>-<sha>/`, which ignores itself in git.
4. Write the **how to run** note into `run.json`'s `how_to_run`: how to start
   the app or server (the exact command), the URL, test accounts and seed
   data, flags. The verifier gets this note and nothing else from you. With
   master checks in the run, say how to start every repo they use.

## 2. Review (reviewer sub-agent)

Start a sub-agent with fresh context. Give it **only**: the path of
`$SKILL/roles/reviewer.md` to read and follow, the run folder, the diff
(`git diff <base>...HEAD`, plus uncommitted changes if any), the PR
description and the linked issue, and the master file's path if `master find`
printed one (also when the person said no to running it). **Not** your conversation, your plan or
your opinion of what is risky: the point is that it doesn't share your blind
spots.

It writes `sections`, `not_covered` and any "Found in review" items into
`run.json`. Check that `$CLI validate <run>` passes; if not, send the
problems back to the reviewer.

Its reply also says whether the PR could take a **simpler approach**. Settle
that before you verify, because changing the code makes evidence out of date:

- **Small, and the behaviour stays the same:** make the change and commit it,
  then start a new run for the new commit and review that.
- **Changes the approach or what the person gets:** ask the person first, with
  the reviewer's reasons and what it would cost.
- **Not worth it:** leave it, and say why.

Do this once per PR: don't act on simplifications from the second review.
Tell the person every suggestion and what you did with it when you hand over
the page.

## 3. Verify (verifier sub-agent)

Start a second sub-agent with fresh context. Give it: the path of
`$SKILL/roles/verifier.md`, the run folder, and nothing else (the how-to-run
note is in `run.json`). It runs each item, records evidence with the
commands there, and sets statuses. It can't change the checklist and can't
fix code, but can add "Found while verifying" items.

## 4. Fix and recheck

For each `fail`: fix it (or, if the check itself is wrong, say so to the
person; don't edit the item). Commit, then send the verifier back with the
ids of the affected items only. Increase `rounds` in `run.json` each time.
Two rounds is the usual limit: after that, leave failures as `fail`; the
report shows them.

With master checks in the run, a commit also unsettles them:

- **A commit in this repo:** master checks that passed, or that the person
  ticked, on the older commit no longer count. A commit that changes only the
  master file is the exception: it doesn't unsettle them. `$CLI validate <run>`
  lists them; add their ids to the recheck.
- **A commit or uncommitted change in another repo:** commit there, then run
  `$CLI master refresh <run>`. It records the new commits and clears the
  results of the master checks that use a changed repo, and of the ones whose
  evidence this repo's HEAD has moved past. Send the verifier back with the ids
  it prints.

## 5. The person (serve)

Serve the page in the background, output to a log. It exits when the person
presses Done, or when nothing has happened on the page for `--timeout-hours`
(default 12):

```bash
$CLI serve <run> --agent <your name> > <log> 2>&1
```

It refuses an invalid run and lists every problem. It logs
`Serving … at http://127.0.0.1:<port>/`; give the person that URL and a
one-line tally (N failed, M need a person, K passed). Their ticks, problems
and notes save to `page-state.json` as they go, and `report.md` is rewritten
on every change, from the run.json as it is then. A person's tick decides
its check in the report; marks the page filled in from the verifier's
statuses don't.

The person can mark entries under **Not covered** with "Cover this", with a
note. They are not checks yet, so they change no count. When serving ends,
the log lists them under `Requested, not covered yet`, and so does the
report. Then:

1. Send the reviewer back with those entries and notes, to turn each into an
   item and remove it from `not_covered` (`roles/reviewer.md`, section 2).
2. Send the verifier the new ids, and increase `rounds` in `run.json`. Fix
   failures as in section 4; this round doesn't count toward its limit.
3. Serve the run again and give the person the URL. Their earlier ticks stay.

A run keeps the same URL each time it is served (another port only when that
one is taken). If the server has stopped, the page says so and keeps the
ticks in the browser: serve the run again and reload the page to save them.
Serving a run that is already served prints `Already serving … at <url>` and
starts nothing.

## 6. Report

`$CLI report <run>` validates the run and writes `report.md`: failed first,
then what needs a person, what passed (with the evidence kind), **Not
covered**, and skipped. Counts come from the data, and evidence taken on an
older commit or with uncommitted changes is marked. Give the person the
report: failures first, each with its note.

To put it on the PR (only when asked): `$CLI share <run>` posts one comment
through `gh` and updates the same comment on later shares. `--dry-run`
prints it instead. Recordings stay local unless `--upload-evidence` (never
for a fork's PR; a public repo also needs `--public`): they go to a
`vibe-sanity-evidence` branch through the API, without touching the
checkout.

## Master checklist

One curated list of checks for all of an app's major functions, run before
major deploys whether or not anything near them changed. It is a JSON file,
`vibe-sanity.master.json`, at the root of the app's main repo (or any path,
with `--master <path>`). Only checks a person ticked get in, unless someone
adds one with `master add` or edits the file. Results never go in it. Its optional
`intro`, a list of paragraphs, is the team's own text at the top of
`master render --html`'s page: how and when they run it, who to ask.

`$CLI init --master` adds its checks to the run, to be run fresh: they are
never carried over, and there is no cap on them. It refuses if a run already
exists for this branch and commit.

A master check can pass only when every repo it uses has a known, clean,
unchanged checkout. `init` names the repos it doesn't know and how to fix
that. For an app in several repos:

- In each other repo, `$CLI master link --checkout` records where it is; or
  pass `--repo <name>=<dir>` to `init`.
- In a repo that doesn't hold the file, `$CLI master link <path>` says where
  it is.

**Showing the list**, when the person asks to see it: `$CLI master render
--html` writes it as a page to `.vibe-sanity/master.html` and opens it. Its
`intro` (the team's own paragraphs) and each item's `added.why` show there.

**The first list**, when the person asks for one:

1. `$CLI master init --app <name> [--repo <name>=<dir>]...` (one `--repo` per
   other repo). It writes an empty draft and prints its path, then each
   repo's name and folder.
2. Start a sub-agent with fresh context. Give it the path of
   `$SKILL/roles/cartographer.md`, the draft's path and the repos' names and
   folders, and nothing else.
3. Run `$CLI master review <draft>` in the background, like `serve`, and give
   the person the URL. Every check starts ticked; they untick what to drop.
   When they press the Send button, the ticked checks are written to the
   master file and the draft is deleted. Unticks are kept in
   `<draft>.state.json` beside the draft until then. Commit neither file.

**Promotion** is how the list grows. The reviewer flags checks that cover a
major function, and the page lists them under "Promote to master checklist",
unticked. On Done (or `$CLI master promote <run>`) the ticked ones are added
to the master file, each with when it was added, the run and PR it came from,
and the reviewer's reason as `added.why`. Tell the person the file changed and
should be committed. An uncommitted master file alone doesn't count as
uncommitted work. Committing it, alone
in its commit, doesn't unsettle the run's master checks: serve, report and
share still work after it. A commit that changes anything else with it does.

## Release runs

To check everything merged since a release, start the run from the saved runs
of those PRs, not from nothing:

```bash
$CLI init --since <ref> --title "<title>"
```

(`<ref>` is a tag, branch or commit.) Checks that passed on an earlier PR and
whose files haven't changed come in with that result, as "carried over"; so do
checks covered by tests. The rest come in without a status, and so does
anything only a person ticked: they tick it again for the release. A check the person marked as a problem
runs again too, unless a later run of that PR passed it. Then
follow the normal flow above. Give the reviewer the diff `<ref>..HEAD` and tell it to follow the "Release run"
section of `$SKILL/roles/reviewer.md`. The verifier runs every item without a
status, as always. Commit before `validate`: a carried check with uncommitted
changes under its paths is refused.

Checks that can only run once the release is public (installed apps
updating from the live feed, public download links, store listings) have the
status `after_release`: they are listed apart and are not part of the
go/no-go. After publishing, `serve` the same run again so the person can tick
them, then `report`. A failure there points to a patch release.

Runs are saved to a history outside the repo when the person presses Done and
on `report`: `~/.local/share/vibe-sanity`, or `$VIBE_SANITY_DATA` or
`$XDG_DATA_HOME/vibe-sanity`. Nothing is added to the repo or its
`.gitignore`.

PRs are found through `gh` for GitHub. For Bitbucket Cloud, set the email in
`VIBE_SANITY_BITBUCKET_EMAIL`, `BITBUCKET_EMAIL` or `BB_EMAIL`, and the API
token in `VIBE_SANITY_BITBUCKET_TOKEN`, `BITBUCKET_API_TOKEN` or the macOS
keychain item `bitbucket-api-token`. The token needs read access to pull
requests and repositories only.

## Agents without sub-agents

If you can't start a sub-agent, run the roles as separate steps: finish
your work, clear or compact your context if you can, then read
`roles/reviewer.md` and act only as the reviewer, then `roles/verifier.md`
and act only as the verifier. Set `roles.separate` to `false` in `run.json`:
the page and the report then say "Roles run in one context", so a reader
knows the review was not independent.

## Commands

```
$CLI init     [--title <text>]                        start a run; prints its folder
$CLI init     --since <ref> [--title <text>]          a release run from the saved runs since <ref>
$CLI validate <run>                                   every problem with run.json
$CLI set      <run> <item> <status> [--note <text>]   refused without the evidence the status needs
$CLI add      <run> --section <heading> --id <id> --text <text>   a "Found while verifying" item
$CLI run      <run> --item <id> [--kind test] -- <command...>   run it, keep the output as evidence
$CLI attach   <run> --item <id> --kind <kind> --summary <text> (--path <file> | --text <text>)
$CLI import   <run> <runner results.json>             recordings and statuses from the runner
$CLI serve    <run> [--agent <name>] [--no-open]
$CLI report   <run>
$CLI render   <run> [--output <html>]                 a static page, no saving back
$CLI history  save <run>                              copy a run into this repo's saved history
$CLI history  list                                    the saved runs for this repo
$CLI clean    [--days 30] [--keep 20] [--gone] [--dry-run]   delete old runs and saved runs; only when asked
$CLI share    <run> [--dry-run] [--upload-evidence [--public]] [--pr <n>]

$CLI init     ... --master [<path>] [--repo <name>=<dir>]   add the master checks to the run
$CLI master find                                      the master file for this repo, or nothing
$CLI master init --app <name> [--repo <name>=<dir>]... [--output <path>]   start the first list's draft
$CLI master review <draft>                            the person prunes it
$CLI master link [<path>] [--checkout]                where the file is; where this repo is
$CLI master add --area <heading> --id <id> --text <text> [--repo <name>] ...
$CLI master remove <id>
$CLI master list
$CLI master render [--output <md>]                    the list as markdown
$CLI master render --html [--output <html>] [--no-open]   the list as a page (default .vibe-sanity/master.html)
$CLI master validate
$CLI master promote <run>                             add the ticked candidates
$CLI master refresh <run> [--repo <name>=<dir>]...    record the other repos' commits again; clear what moved
```

Statuses: `pass` (seen working), `fail` (seen broken, or found broken in
review), `covered` (automated tests only), `blocked` (couldn't run: say
why), `needs_human` (only a person can judge: say why), `skip` (not run on
purpose: say why), `after_release` (can only be checked once the release is
public: say why). An item with no status was not run.

A plain markdown checklist still works for a quick list without a run:
`$CLI serve <checklist.md> [--results <json>]` (see `roles/reviewer.md` for
how to write the items).
