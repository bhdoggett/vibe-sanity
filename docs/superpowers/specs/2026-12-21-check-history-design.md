# Check history and release runs

Status: approved by the owner, 2026-12-21.

## Intent

Today every vibe-sanity run starts from nothing: the reviewer reads the diff
and writes a fresh checklist, and the verifier runs all of it. That is right
for one PR. It is wasteful for a release. A run such as "v0.25 pre-release:
everything since v0.24.0" covers PRs that each already had a run, with
checks written, evidence recorded and a person's ticks. Today all of that is
thrown away and rebuilt.

This feature keeps each run's checks, results and evidence after the run, so
that a release run:

1. **Reuses the checklist.** It starts from the checks the PR runs in the
   range already wrote. The reviewer edits that list instead of writing a new
   one. This is the main value: the items stay the same from one step to the
   next.
2. **Carries over results when there is no doubt.** A check that passed on a
   PR, where nothing that could affect it has changed since, comes over
   already checked, with its evidence. When there is any doubt, the check is
   run again, but with its text and steps reused.

## Goals

- Checks, results and evidence from every run are kept locally after the run.
- `init --since <ref>` starts a release run prefilled with the checks from the
  runs of PRs merged in `<ref>..HEAD`.
- A saved check carries over as passed, with its evidence, only when the tool
  has confirmed that none of its paths changed since it passed. The tool
  enforces this rule; the agent cannot override it to carry a check over.
- The release reviewer can make the list stricter (send a carried check back
  to be run again, merge duplicates, retire stale checks, add checks), never
  looser.
- The page and report show carried checks as their own group, with the PR and
  commit each one passed on.
- Every saved check stays in a release run. There is no cap on saved checks,
  and no cap on checks to run again.

## Non-goals (v1)

- Sharing history between people or machines. v1 is local only.
- A server, self-hosted or hosted, and accounts. Those come later (see
  "Later").
- Reusing history inside PR runs, for example a second run on the same branch.
  `init` without `--since` behaves exactly as today.
- Changing the 5-to-12 cap for PR runs.

## Anti-goals

- **A check passes that should have been run again.** A wrong carry-over is
  worse than no carry-over: it looks like evidence and isn't. Every rule below
  leans toward running again.
- **Anything added to the user's repo.** No line in their `.gitignore`, no
  file committed to the working tree, no branch or ref pushed. The run folder
  already ignores itself with its own `.vibe-sanity/.gitignore`, and that does
  not change.
- **A storage design that has to be rewritten for a server.** v1 is local,
  but all history access goes through one interface so that a server is a
  second implementation, not a rewrite.

## Constraints

- Plain Node 22.18 or later, no dependencies, like the rest of `page/`.
- `git` is required, as today. A PR host is optional: GitHub through `gh`,
  or Bitbucket Cloud through its REST API with an API token. With one, PRs
  are matched exactly; without one, matching falls back to git history (see
  "Finding the runs for a range").
- Both GitHub and Bitbucket Cloud must work equally well. The owner works
  with Bitbucket daily, using a Bitbucket API token stored locally.
- Squash merges are common, so a PR's commits usually aren't in
  `git log <ref>..HEAD`. Matching cannot rely on commit shas alone.
- The existing evidence rules stay: evidence files live in the run folder and
  match their sha256, a UI pass needs a recording, and evidence from an older
  commit is marked.

## Approaches considered

**A. Saved checks with path anchors and carry-over, in one release. (Chosen.)**
A local store outside the repo holds snapshots of finished runs. Each check
records the paths it depends on. A release run collects the checks from the
PR runs in the range, and the tool decides from a path diff which results may
carry over. This delivers both values, the reused checklist and carried
evidence. It is the bigger build: new schema fields, a store, path diffing
and a release mode.

**B. Reuse the checklist first, add carry-over later.** The same store and
release mode, but every check is run again in v1. About half the work and no
risk of a wrong carry-over, but a release still re-runs everything, including
slow UI recordings. Nothing in B would have been thrown away by A.

The owner chose A: carry-over is what makes a release run fast.

Ruled out before the choice: storing history in git (a hidden ref like
`refs/vibe-sanity/history`, or git notes) and a server. Both are about
sharing, which v1 does not do.

## Design

### The store

- Location: `$VIBE_SANITY_DATA` if set, else `$XDG_DATA_HOME/vibe-sanity`,
  else `~/.local/share/vibe-sanity`. Under it, one folder per repo:
  `repos/<repo id>/`.
- **Repo id:** the hash of the repo's root commit
  (`git rev-list --max-parents=0 HEAD`, the first one sorted if there are
  several). It is the same in every clone and worktree and needs no network.
- **What is stored:** a snapshot of each finished run, under
  `repos/<repo id>/runs/<run folder name>/`. The snapshot is a copy of the run
  folder: `run.json`, `page-state.json` (the person's ticks), and the
  `evidence/` files. `report.md`, `checklist.md` and `page.html` are not
  copied; they are generated.
- **When a run is saved:** automatically when the person presses Done in
  `serve`, and on every `report`. Saving again replaces that run's snapshot.
  A manual `cli.ts history save <run>` does the same.
- **Pruning (builder's call on mechanism):** keep the newest passing evidence
  for each check id per branch; evidence files of older, superseded passing
  results may be deleted when a newer snapshot of the same branch is saved.
  `run.json` and `page-state.json` are always kept; they are small.
- **Interface:** all reads and writes go through one module,
  `page/history.ts`, with an interface along these lines:

  ```ts
  interface HistoryStore {
    save(runDir: string): void;                // snapshot a run folder
    list(): SavedRunInfo[];                     // folder name, branch, commit, created_at, title
    read(name: string): { run: Run; state: PageState; dir: string };
    /** The starting checks of a release run, written by `init --since`. */
    writeStart(runName: string, start: ReleaseStart): void;
    readStart(runName: string): ReleaseStart | undefined;
  }
  ```

  `LocalHistoryStore` implements it on the file system. A future server
  client implements the same interface. Nothing outside `history.ts` knows
  where history lives.

### Schema changes (`run.json`)

Two new optional fields on an item:

- `paths: string[]`: git pathspecs (files, folders, globs such as
  `src/bridge/**`) that the check depends on. The reviewer writes them. An
  item without `paths` can never carry over.
- `carried`: set only on an item that came over with its result. It holds
  `{ run: <saved run folder name>, branch, pr?: number, commit }`, where
  `commit` is the commit its evidence was taken on.

And one new optional field on the run:

- `since`: the ref a release run was started from, e.g. `v0.24.0`. Its
  presence marks a release run.
- `retired`: a list of `{ id, text, reason }` for saved checks the release
  reviewer decided no longer apply (the feature was removed, or the check was
  merged into another). They show in the report so nothing disappears
  silently.

Older run files without these fields stay valid. Whether this bumps
`schema_version` to 2 is the builder's call; reading version 1 files must keep
working.

### Finding the runs for a range

`init --since <ref>` finds the PRs merged in `<ref>..HEAD`, then the saved
runs for them:

1. **Ask the PR host for merged PRs.** The host is picked from the `origin`
   remote's URL. Each host returns, for every PR merged since `<ref>`'s commit
   date: its number, title, source branch and merge commit. A PR is in the
   range when its merge commit is in `git log <ref>..HEAD`. The merge commit
   is the squash commit for a squash merge, so this works for merge, squash
   and fast-forward merges alike.
   - **GitHub:** `gh pr list --state merged --search "merged:>=<date>"
     --json number,title,headRefName,mergeCommit --limit 1000`.
   - **Bitbucket Cloud:** `GET https://api.bitbucket.org/2.0/repositories/
     {workspace}/{repo}/pullrequests?state=MERGED&q=updated_on>="<date>"`,
     following `next` for more pages, reading `id`, `title`,
     `source.branch.name` and `merge_commit.hash`. Bitbucket returns a
     shortened merge-commit hash, so it is matched as a prefix of a full sha
     in the range.
   - Each host sits behind one small `PrHost` interface (`mergedPrs(since)`)
     in its own module, so adding another host later (GitLab, Bitbucket Data
     Center) is one more module.
2. **Without a host, or for commits no PR covers:** take the branch from merge
   commit messages ("Merge pull request #n from owner/branch", "Merge branch
   'x'"), and also take any saved run whose `commit` is an ancestor of HEAD and
   not of `<ref>`. Squash-merged PRs aren't found this way; `init` says how
   many commits it could not match, and why (no host configured, or the
   host's call failed).
3. Saved runs are matched by branch name. When a branch has several saved
   runs, all of them are used: for each check id, the newest result wins.
4. A saved run whose commit is already in `<ref>` (an ancestor of it) is
   skipped, so an old run from a reused branch name (`fix-typo`, `deps`)
   doesn't come in. A PR verified before `<ref>` but merged after it still
   comes in. A squashed or rebased branch counts as in `<ref>` when its
   changes are found there. When the
   run's commits no longer exist locally (a deleted, squash-merged branch) and
   it was created before `<ref>`'s commit date, or when only a copy of its
   changes is in `<ref>`, it comes in only if its branch has no other saved run
   that does. Its checks then run again unless the carry-over rule allows them.
5. **Release runs are never used as a source**, only PR runs (a run without
   `since`). A release run's own re-checks don't feed a later release in v1.
   Running `init --since` again on a newer HEAD starts again from the PR runs.

`init` prints what it found: each PR, its branch, the saved runs used, and any
commits it could not match.

### Bitbucket credentials

Bitbucket Cloud uses an Atlassian API token with basic auth (account email
and token). vibe-sanity reads them in this order, and never asks for them:

- **Email:** `VIBE_SANITY_BITBUCKET_EMAIL`, else `BITBUCKET_EMAIL`, else
  `BB_EMAIL`.
- **Token:** `VIBE_SANITY_BITBUCKET_TOKEN`, else `BITBUCKET_API_TOKEN`, else,
  on macOS, the keychain item `bitbucket-api-token`
  (`security find-generic-password -s bitbucket-api-token -w`). The keychain
  item is how the owner stores it today.

The token is sent from Node's `fetch` in a header, never as a command-line
argument and never written to a file, log, run folder or the store. Errors
name which variable or keychain item was missing, never its value. The
token needs read access to pull requests and repositories only.

With no credentials, a Bitbucket repo falls back to git history, and `init`
says which variables it looked for.

### Building the release run

`init --since <ref>` creates a normal run folder for the current branch and
commit, sets `since`, and fills `sections` from the matched runs:

- One section per PR, headed with the PR number and title (or the branch when
  there is no PR). The release reviewer may regroup.
- Each saved check is copied in with its `id`, `text`, `steps`, `surface`,
  `risk` and `paths`. If two runs used the same id for different text, the
  later one is renamed by suffixing the PR number, and the reviewer decides
  whether they are duplicates.
- Saved `not_covered` lines from each PR run are collected into the release
  run's `not_covered`, labelled with their PR.
- Then each check gets the carry-over test below. A check that passes the test
  is copied in with its status, note and evidence, and `carried` set; its
  evidence files are copied into the new run folder, keeping their sha256 and
  their original `commit`. Every other check is copied in without a status,
  ready for the verifier.

### The carry-over rule

A saved check carries over only when **all** of these hold:

1. Its newest result is `pass` or `covered`, or a person ticked it done on the
   page (a person's tick counts as evidence today, and keeps counting; see
   "A person's tick" below).
2. None of its evidence was taken with uncommitted changes.
3. It has `paths`.
4. The commit its evidence was taken on still exists locally.
5. `git diff --quiet <that commit> <release HEAD> -- <paths>` reports no
   change. This compares the two trees, so it works whether the PR was
   merged, squashed or rebased.

Anything else is run again: `fail`, `blocked`, `needs_human` without a
person's tick, `skip`, no status, missing paths, a missing commit, dirty
evidence, or any change under the paths.

**How carried results appear:**

- A carried `pass` stays `pass`, in the Carried over group.
- A carried `covered` stays `covered`. It is never counted as passed: it
  lands in Needs a person, as `covered` does today, marked as carried.
- A carried person's tick: see below.

**Enforcement.** Everything an agent could edit in `run.json` is checked
against the store, not trusted. `validate` (and so `serve`, `report` and
`share`), for a run with `since`:

1. Reads the run's **starting set** from the store (`readStart`). `init
   --since` writes it there, outside the run folder: every saved check it
   copied in, with its source run, saved `text`, `steps` and `paths`, and
   whether it was carried. Each starting id must still be in the run, or in
   `retired` with a reason (for a merge, the id it was merged into). A check
   cannot quietly disappear.
2. For every item with `carried`: reads the source run from the store and
   confirms the item exists there with the saved result (rule 1), that the
   carried evidence matches the saved evidence (kind, commit, sha256), that
   `text` and `steps` are unchanged, and that `paths` are the saved paths or
   wider (every saved pathspec is still present). Then it re-checks rules 2
   to 5 against the run's own commit.
3. If the store, the starting set or the source run is missing, every carried
   item is invalid: it must be run again.

An item that fails makes the run invalid, with a problem naming the item and
the reason (for example the changed files). The agent can make the list
stricter (remove `carried`, clear a status, widen `paths`, add checks), never
looser.

### A person's tick

> Superseded on 2026-12-23: ticks no longer carry. An agent can write
> `page-state.json`, so a carried tick could count as a person's decision that
> no person made. The person ticks again in the release run.

A check a person ticked done on the page, with nothing under its paths
changed since, carries over as ticked.

- **Saving:** when a run is saved, each item the person ticked done gets a
  `person` evidence entry in the snapshot's `run.json`: `{ kind: "person",
  origin: "person", summary: "Ticked done by a person", commit: <the run's
  commit when ticked>, dirty: <the tree's state then> }`. The tick is matched
  to the item by id here, at save time, so later reordering doesn't matter.
  `person` is a new evidence kind and `person` a new evidence origin; both are
  only valid on carried items and in snapshots.
- **In the release run:** the item comes over with that evidence and
  `carried` set, and starts ticked on the page. The report shows "ticked by a
  person on `abc1234` (PR #18)" and counts it in "decided by a person", as a
  person's tick counts today.
- **Rules:** the same carry-over rule applies, with the tick's commit as the
  evidence commit. A tick given while the tree was dirty never carries.
- A person can untick it in the release run; that sends it back to be run.

### The release reviewer

`roles/reviewer.md` gets a "Release run" section. In a release run the
reviewer gets the run folder (already filled), the diff `<ref>..HEAD`, and the
list of PRs. It:

- reads the whole diff, as in a PR run, and looks for risks between PRs that
  no single PR's checks cover, such as two PRs touching the same shared code.
  Those become new checks, with `paths`.
- may send any carried check back to be run again (remove `carried`, its
  status and its evidence), for example when a shared helper outside its
  paths changed. It writes a one-line reason in the item's `note`.
- merges duplicate checks from different PRs into one item.
- retires checks that no longer apply, into `retired`, with a reason.
- may improve a check's `paths` (for example, add a shared helper). Changing
  `paths` on a carried item re-runs the carry-over rule in `validate`.
- ranks all checks to run by risk, highest first. There is no cap.
- adds `paths` to every new check it writes, in PR runs too. The PR-run part
  of `reviewer.md` gains a line on writing `paths`: the files and folders
  whose change could break this check, erring wide.

The verifier is unchanged: it runs every item without a status.

### The release run is a normal run

Apart from how it starts, a release run follows `SKILL.md` as a PR run does:
the implementer writes `how_to_run`, the release reviewer edits the list, the
verifier runs every item without a status, failures get fix rounds, the
person uses the page, and `report` writes the report. `SKILL.md` gets a short
"Release runs" section saying this, and which reviewer instructions to use.

### Page and report

- **Report:** a new group, **Carried over (N)**, after Passed, for carried
  passes. Carried `covered` items and carried person's ticks stay in the
  groups they belong to today (Needs a person, decided by a person), each
  marked "carried over from PR #18". Each line in Carried over shows the
  check, "passed on `abc1234` (PR #18)", and its evidence kind. Retired
  checks get their own group with their reasons. The summary line counts
  carried checks separately, for example "12 passed (7 carried over)".
- **Page:** carried items start ticked, like passes today, with a "Carried
  over from PR #18" badge next to the agent badge. Their evidence opens as
  usual and shows the existing "checked on abc1234" mark. Retired checks show
  in a collapsed list like Not covered.

### Commands

```
$CLI init --since <ref> [--title <text>]   start a release run from saved runs in <ref>..HEAD
$CLI history save <run>                    save a run to the store (also automatic)
$CLI history list                          saved runs for this repo
```

## Decisions

The owner decided:

- Approach A: carry-over and checklist reuse together.
- v1 is local only; a self-hosted server, then a hosted service, come later.
- If there is any doubt, a check is run again; reusing its text and steps
  still helps.
- Every saved check stays in a release run; no cap.
- A person's tick carries over like agent evidence.
- PR matching must work as well with Bitbucket Cloud (API token) as with
  GitHub.

Calls made while writing this up (the owner can overrule):

- The store location and the repo id (root commit hash).
- Saving automatically on Done and on `report`.
- `validate` checks carried items against the store; a missing store means
  every carried item is run again.
- A carried `covered` stays `covered` and never counts as passed.
- Release runs are never a source for later release runs in v1.
- Saved runs whose commit is already in the `--since` ref are skipped; the
  date decides only when the commit is gone. (Changed after the final review:
  a date-only rule dropped PRs verified before the release cut.)
- PR runs keep the 5-to-12 cap.
- PRs are found by listing merged PRs and matching their merge commits, on
  both hosts, rather than asking per commit.
- Bitbucket credential names and lookup order, including the owner's
  existing `BB_EMAIL` and keychain item.

## Later (not in this spec)

1. **`share` to Bitbucket PRs.** `share` posts to GitHub only today. Posting
   the report as a Bitbucket PR comment is separate work, tracked as a
   follow-up.
2. **Self-hosted server.** A `HistoryStore` implementation that talks to a
   small server a team runs itself, so release runs see every teammate's PR
   runs.
3. **Hosted service with accounts.**
4. **Reuse inside PR runs:** a run on a branch that already has saved runs
   starts from them.

## Left to the builder

- The pruning mechanism and when it runs.
- Whether the schema change bumps `schema_version`.
- Exact wording on the page and in the report, following the existing style.
- How `init` reports unmatched commits.
- Test layout, following the existing `*.test.ts` files, including a test
  repo built in a temp folder for the path-diff and squash-merge cases.
