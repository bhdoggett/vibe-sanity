# Master checklist

Status: draft for the owner's approval, 2026-12-23.

## Intent

A vibe-sanity run checks one change: the reviewer reads a diff and writes
checks for what that diff could break. A release run (`init --since`) checks
everything merged since a ref. Both are scoped to what changed. Neither
catches "login is broken and no PR touched login".

Before a major production deploy, a team wants to know that every major
function of the app still works, changed or not. This feature adds a
**master checklist**: one curated, long-lived list per app, covering all of
its major functions, that grows over time and is run before major deploys.

It is separate from per-PR checklists. Some checks will overlap; that is
fine and handled.

## Goals

- One master list per app, in a plain JSON file the team can see, review and
  share. Committing it to a repo is optional; it can live anywhere.
- An app can span several repos. The master list can cover all of them, and
  usually lives in the most important one.
- A first list can be drafted by an agent across the app's repos, so it
  starts out covering all major functions. The person prunes the draft
  before anything is saved.
- The list grows mainly by **promotion from PR runs**: the PR reviewer flags
  checks that cover a major app function, and the person ticks which to
  promote. The list can also be edited by hand or with a command.
- When a master list exists, the implementer **asks the person explicitly**,
  at the start of every vibe-sanity run, whether to run it too.
- On yes, master items join the same run: one page, one report, one
  go/no-go.
- Master items always run fresh: never carried over.

## Non-goals (v1)

- Syncing the list with a server or between machines. The file is the
  sharing mechanism (git, a shared drive, upload anywhere).
- Running master items against a deployed environment the tool knows about.
  Where to point the app is in `how_to_run`, as today.
- Retiring master items from inside a run. Removal is a hand edit or
  `master remove`.
- Scheduling master runs.

## Anti-goals

- **The agent changes the master list without the person's tick.** Every
  addition, from the bootstrap or from a promotion, is ticked by a person.
- **A master item passes without being run in this run.** No carry-over, no
  reuse of results from saved history.
- **A master item quietly drops out of a run.** Every item in the list must
  be in the run, or merged into an item that is.
- **A file appears in the user's repo they didn't ask for.** The master file
  exists only once someone creates it. No file is written into a repo that
  doesn't hold the list.
- **Results written into the master file.** The list stays a list; results
  stay in the run folder.

## Constraints

- Plain Node 22.18 or later, no dependencies, like the rest of `page/`.
- The existing evidence rules, statuses, page and report stay; master items
  follow them like any other item.
- PR runs keep their 5-to-12 cap. Master items don't count toward it and
  have no cap.
- Existing run files stay valid.

## Approaches considered

**A. Extend the current CLI and run format, with a JSON master file.
(Chosen.)** `init --master` copies master items into `run.json` as their own
group. New `master` commands manage the file. The reviewer gains a "flag
master candidates" step; the page gains a "Promote to master" group. Reuses
the verifier, evidence rules, page, report and history. Smallest new
surface.

**B. A separate companion skill.** Its own commands and flow, handing items
to a normal run. Cleaner boundary, but duplicates run setup, page wiring and
docs, and two skills drift. A poor fit for one combined run.

**C. Like A, with a markdown master file.** Easier to hand-edit, and `serve`
already reads markdown checklists. But `steps`, `paths`, `surface` and
`repo` need markup conventions, and promotions must round-trip through hand
edits without mangling them. More fragile.

The owner chose A, with the first-list bootstrap included. Readable review
of the list comes from `master render`, which prints it as markdown.

## Design

### The master file

Default name and place: `vibe-sanity.master.json` at the root of the app's
main repo. It sits outside `.vibe-sanity/` because that folder ignores
itself in git; at the root it is obvious and easy to commit. Committing it
is the team's choice.

Any other path works: every command that reads the list takes
`--master <path>`.

```json
{
  "schema_version": 1,
  "app": "Acme",
  "repos": [
    { "name": "web", "remote": "git@github.com:acme/web.git" },
    { "name": "api", "remote": "git@github.com:acme/api.git" }
  ],
  "areas": [
    {
      "heading": "Sign in",
      "note": "optional setup text",
      "items": [
        {
          "id": "sign-in-email",
          "text": "Sign in with the seeded user's email and password: the dashboard opens",
          "steps": ["Open /login", "Enter user@example.com / password", "Submit"],
          "surface": "ui",
          "risk": "high",
          "repo": "web",
          "paths": ["src/auth/", "src/pages/login.tsx"],
          "added": { "on": "2026-12-23", "from": "bootstrap" }
        }
      ]
    }
  ]
}
```

- `repos`: the app's repos, each with a short `name` and its git remote URL.
  The remote identifies a repo across clones. A one-repo app lists one.
- Item fields mean what they mean in `run.json` (see `roles/reviewer.md`),
  plus:
  - `repo`: which repo `paths` are relative to. Required when `repos` has
    more than one entry.
  - `uses` (optional): other repos this check also runs through, by name
    (sign-in in `web` also uses `api`). Together with `repo`, these are the
    item's repos for the known-commit rule below.
  - `added`: `{ on, from }`, where `from` is `bootstrap`, `manual`, or the
    run it was promoted from (`<branch>-<sha>`, with `pr` when known).
- No `status`, `note` from a run, or `evidence`: those never go in this file.
- Ids are unique across the whole file.
- The JSON is written with stable key order and two-space indent, one item
  per block, so diffs in a PR stay readable.

### Finding the master file

In order:

1. `--master <path>` on the command.
2. `vibe-sanity.master.json` at the current repo's root.
3. A local link: `~/.config/vibe-sanity/masters.json` maps a repo's remote
   URL to a master file path on this machine. `$CLI master link <path>`
   writes the entry for the current repo. This is how a secondary repo
   (`api`) finds the list that lives in `web`, without committing a
   machine-specific path anywhere.

If none is found, there is no master list and nothing changes from today.

### The question

`SKILL.md` step 1 gains: before `init`, run `$CLI master find`. If it prints
a path, ask the person, in plain words, whether to run the master checklist
(N items, from that file) as part of this run. Ask every time. Never assume
yes, never skip the question. The answer decides whether `init` gets
`--master`.

This applies to PR runs and release runs alike.

### A run with master items

`$CLI init [--since <ref>] --master [<path>]`:

- Copies every master item into `run.json` after the run's own sections,
  as sections headed `Master: <area heading>`. Each item gets
  `origin: "master"` (a new item origin) and keeps `repo` and `paths`.
- Records on the run: `master: { path, sha256, app, ids: [...] }`, the file
  and the exact list of ids it held. A copy of that id list is also written
  to the history store's starting set, as release runs do today, so it can't
  be edited away inside the run folder.
- Records, for each repo in `repos`, its local checkout, HEAD commit and
  whether it was dirty: `master.repos: { web: { dir, commit, dirty }, ... }`.
  The run's own repo is known. Another repo is known through the link file
  (which can also map a repo name to a checkout directory) or
  `--repo <name>=<dir>`. A repo with no known checkout is recorded as
  unknown, and `init` says which and how to fix it.

**Overlap.** The reviewer reads the master items along with the diff. When a
PR or release item and a master item check the same thing, the master item
wins: the reviewer moves the run's own item into `retired` with
`merged_into: <master id>` and a reason. The master item keeps its wording.
If the run's item checked something the master item doesn't, it is not a
duplicate: keep both. A master item is never merged away.

**Rules `validate` enforces** for a run with `master`:

1. Every id in the starting set is in the run, as an item with
   `origin: "master"`.
2. No master item has `carried`.
3. Every piece of evidence on a master item was recorded in this run (on
   its starting commit or a later fix-round commit), never copied in from
   another run. Evidence on an older commit of the same run is marked, as
   today, not refused.
4. A master item's `text` and `steps` match the wording recorded in the
   starting set (not the live file, which may change during the run).
5. **Known commits only (owner's decision).** A master item can be `pass`
   or `covered`, or count as ticked by a person, only when every one of its
   repos (`repo` plus `uses`) has a known checkout that was clean when
   recorded, and its HEAD still equals the recorded commit when `validate`
   runs (so `serve`, `report` and `share` check it again). Otherwise the
   status is refused, with a problem naming the repo and the fix: link or
   pass the checkout, commit or stash its changes, then `init` again or
   rerun the item. This applies to master items only; PR items keep
   today's rules. A pre-deploy run against a deployed environment with no
   local checkout cannot pass those items: that is deliberate.
   The reviewer can't soften a master check inside a run; to change one,
   edit the master file.

If the starting set is missing from the store, rule 1 is checked against
`run.json`'s own `master.ids` and the report says the check was weaker.

**History and release runs.** Saved runs keep master items. `init --since`
skips items with `origin: "master"` when collecting checks from saved PR
runs: master items come only from the master file, always fresh. A PR item
retired with `merged_into` a master id is collected back as a normal check
without a status (never carried), so a later release run without `--master`
still checks it.

**Verifier.** Unchanged. It runs every item without a status, master items
included. Items in another repo run against the app as `how_to_run`
describes; for a multi-repo app, the implementer's `how_to_run` note must
say how to bring up every repo the master items need.

### Page and report

- Master sections show after the run's own sections, each item with a
  "Master" badge.
- Report summary adds a line: "Master checklist: 18 of 20 passed, 1 failed,
  1 needs a person." Master items still land in the normal status groups
  (failed first), each marked "master".
- The go/no-go includes master items.
- The report names the master file, its sha256, and each repo's commit.
  Master items held back by the known-commit rule show in Failed or
  Needs a person with the repo named, never as passed.

### Promotion from PR runs

**Reviewer.** `roles/reviewer.md` gains a step: for each item it writes, ask
whether it checks a major function of the app that should be checked
before every major deploy, not just this change. If so, set
`master_candidate: { area: "<area heading>", reason: "<one line>" }`. The
area should match an existing master area when one fits. Don't flag items
that duplicate an existing master item.

Candidates are flagged in every run where `master find` found a file,
whether or not the person said yes to running it: promotion is the main
way the list grows, and a "no" to running it is not a "no" to growing it.
`init` records the file found as `master_ref: { path }` even without
`--master`; the four rules above apply only with `--master`. The
implementer gives the reviewer the master file's path along with the diff,
so it can match areas and skip duplicates. With no master file, the step is
skipped: the first list comes only from `master init` (below), and
promotion never creates the file.

**Page.** A "Promote to master checklist" group lists candidates, each with
its area, reason and an unticked box. Ticks save to `page-state.json`.

**On Done** (and on `$CLI master promote <run>`, the same thing from the
command line): every ticked candidate is appended to the master file under
its area (created if new), with `origin`, `status`, `note`, `evidence` and
`carried` dropped, `repo` set to the run's repo, and `added.from` set to the
run. If an id already exists in the file, the promoted one gets the run's
branch as a suffix. The command prints what it added and reminds the person
the master file is now changed in its repo, ready to commit. A run
records which candidates it has promoted, so a second Done or `promote`
adds nothing twice. Remote URLs are compared after normalising ssh and
https forms.

An item that passed or failed can both be promoted: promotion is about
coverage, not the result.

### The first list (bootstrap)

`$CLI master init --app <name> [--repo <name>=<dir> ...] [--output <path>]`
starts a bootstrap: it writes an empty draft master file
(`<output>.draft.json`, default next to where the master file will go) with
`repos` filled from each directory's `origin` remote, and prints the draft
path.

The implementer then starts a sub-agent with fresh context and the new
`roles/cartographer.md`. That role:

- Reads each repo's README, routes, screens, CLI commands, public API, jobs
  and config to list the app's major functions.
- Groups them into areas, and writes one or more items per function into
  the draft, in the item format above, with `paths`, `repo` and
  `added.from: "bootstrap"`.
- Aims for complete coverage of major functions, not depth: one clear check
  per function beats five edge cases. No cap.
- Lists, in the draft's `not_covered`, functions it found but could not
  write a clear check for, and why.

Then `$CLI master review <draft>` serves the draft on the page with every
item ticked. The person unticks what to drop (and can add notes). On Done,
the kept items are written to the master file and the draft is deleted.
Nothing reaches the master file without this step.

### Other master commands

```
$CLI master find                         print the master file path for this repo, or nothing
$CLI master init --app <name> [--repo <name>=<dir> ...] [--output <path>]
$CLI master review <draft>               the person prunes a draft; Done writes the master file
$CLI master link <path>                  this repo uses the master file at <path> (local only)
$CLI master add --area <heading> --id <id> --text <text> [--surface ...] [--repo ...] [--paths ...]
$CLI master remove <id>
$CLI master list
$CLI master render [--output <md>]       the list as readable markdown
$CLI master validate                     every problem with the master file
$CLI master promote <run>                write the ticked candidates of a run
$CLI init ... --master [<path>]          include the master items in this run
```

Every command that reads the list also takes `--master <path>`.

## Decisions

The owner decided:

- One curated master list per app, separate from PR checklists; overlap is
  fine.
- Visible to the team: a file that may be committed, or saved and shared
  anywhere.
- It can cover several repos and will usually live in the most important
  one.
- Growth: both promotion from PR runs (the main path) and direct edits.
- The agent asks explicitly, every run, whether to run the master list.
- One combined run; master items always run fresh.
- Approach A with a JSON file, including the first-list bootstrap.
- Master items pass only against known, clean, unchanged commits in every
  repo they use; anything else blocks them (rule 5).

Calls made while writing this up (the owner can overrule):

- File name and default place: `vibe-sanity.master.json` at the repo root.
- Secondary repos find the list through a local link file, not a committed
  pointer.
- The question is asked for PR runs and release runs alike.
- New item origin `master`, new optional field `master_candidate`,
  new run fields `master` and `master_ref`.
- On overlap the master item wins and the run's item is retired into it;
  a master item is never merged away, and its text and steps can't change
  inside a run.
- Candidates are flagged whenever a master file is found, even when the
  person declined to run it. Promotion never creates the master file.
- A promotion keeps the item whatever its result.
- Bootstrap uses a new fresh-context role, `roles/cartographer.md`, and a
  page review before writing.
- The `uses` field, so the known-commit rule covers repos a check runs
  through, not only the one its paths live in.

## Left to the builder

- Whether this bumps `run.json`'s `schema_version`; reading version 1 files
  must keep working.
- How `master review` reuses the page (a mode of `serve` or its own
  command).
- Exact wording of the question in `SKILL.md`.
