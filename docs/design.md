# Design: vibe-sanity, a verification gate before merge

**Status:** approved 2026-12-21; phases 0 to 2 built on branch `verification-gate` (see the checkboxes).
**Name:** vibe-sanity (repo, plugin, skill). Domain: vibesanity.dev. Keep the name in one constant.

This revises the "agent verification checklist" draft against what this repo already does. The biggest change: the checklist is written **after** the work, as the last step before a PR merges. There is no plan-before-coding phase and no lock phase.

## Problem

Coding agents say "tested" when the work is partly tested or not tested at all. A reviewer can't easily tell what was checked, how, and what was skipped.

Tools such as ProofShot record evidence that something works. vibe-sanity also answers: **what wasn't checked, and what should a person still look at?**

## What it does

1. The PR is mostly done. Before merging, a **reviewer** agent with fresh context reads the change and writes a checklist of what could be broken, ranked by risk.
2. A **verifier** agent runs the checklist like a manual tester and records evidence for each item.
3. The implementer fixes failures; the verifier rechecks the affected items.
4. A person opens the interactive page, ticks what they checked, and presses **Done**.
5. The tool produces a one-page report a reviewer can read in about a minute.

## Goals

- The report is useful without opening any evidence.
- Gaps are always stated, never implied: every report has a "Not covered" section.
- An item can't be `pass` or `fail` without evidence. The tool enforces this, not the skill text.
- Works locally, for one developer, with no account.
- Teams can share reports through GitHub with no extra server.

## Non-goals

- A paid or centrally hosted service, accounts, teams or billing.
- Replacing automated tests, CI or code review.
- One PR comment per checklist item.
- Proving that an agent was honest. See "Trust limits".
- A plan or spec written before coding.

## Roles

The implementer never writes or grades its own checklist.

### Implementer (the agent that did the work)

- Finishes the change and writes a short **"how to run"** note: how to start the app or server, test accounts, seed data, feature flags, the URL.
- Starts the reviewer, then the verifier.
- Fixes failures the verifier reports. It cannot change statuses.

### Reviewer (sub-agent, fresh context)

- Input: the diff, the PR description, the linked issue. **Not** the implementer's conversation, so it can't inherit its blind spots.
- Works as an adversarial review: "how could this be broken?", not "what did they build?".
- Ranks candidate checks by risk. The top **5 to 12** become checklist items. The rest go to **"Not covered (lower risk)"**, one line each, so the gap is visible.
- Bugs it spots by reading the code become **"Found in review"** items, status `fail` by default, with the file and line as evidence. The verifier can confirm or overturn them by running them.
- Each item is behavior someone can observe, plus how to check it:
  - Good: "Submit the form with an empty email: an inline error shows and no request is sent."
  - Bad: "Form validation works."
- Keeps the existing ordering rules (core of the change first, then what tests can't see, side effects, boundaries, polish).

### Verifier (sub-agent)

- Input: the checklist and the implementer's "how to run" note.
- Runs each item: HTTP for backends, the runner (Playwright) for web, the runner plus bridge for Tauri.
- Records evidence and sets statuses. It **cannot** edit, reword or remove items, and cannot fix code.
- It can add **"Found while verifying"** items for problems it hits along the way.
- Rechecks only the items affected by a fix. About **2 rounds** at most; after that, open failures stay `fail` in the report.

### Person

- Uses the interactive page as today: tick, problem, skip, note, **Done**.
- A person's tick closes a `needs_human` item in the report. It is kept in `page-state.json`, not as evidence, and never carries into a release run. A check the person marked as a problem doesn't carry either, unless a later run of that PR passed it.

### Agents without sub-agents

Codex, Cursor and others may not have sub-agents. They run the same roles as separate steps, clearing context where they can, and the report says **"Roles run in one context"** so a reviewer knows the review was not independent.

## Statuses

| status | meaning | needs |
|---|---|---|
| `pass` | seen working in the running app | evidence; a frontend pass needs a recording |
| `fail` | seen broken, or found broken in review | evidence |
| `covered` | automated tests only, not seen in the app | the test names |
| `blocked` | could not run (env, data, access) | a reason |
| `needs_human` | only a person can judge (look, feel, real device, real account) | a reason |
| `skip` | not run on purpose | a reason |

`covered` is kept from the current tool on top of the draft's statuses. It starts unticked on the page, so a person still checks it.

## Evidence

Each evidence entry records:

- `kind`: `http`, `recording`, `screenshot`, `command`, `code` (file and line), `test` (test names).
- `origin`: who produced it: `reviewer`, `verifier`, `runner`, `implementer`.
- `path` for files, with a `sha256`, so a file swapped after the run is detected.
- `commit`: the commit it was taken on.

Rules, enforced by the tool:

- `pass` and `fail` need at least one evidence entry. A frontend `pass` needs a `recording`.
- `covered` needs `test` evidence. `blocked`, `needs_human` and `skip` need a note.
- Evidence files must live inside the run folder (no paths outside it, no symlinks out).
- `run -- <command>` runs a command and stores its command line, exit code, output and timing as `command` evidence, so the agent doesn't paraphrase.

## Run folder

Runs move out of `~/Downloads` and `~/test-recordings` into the repo:

```
.vibe-sanity/runs/<branch>-<short-sha>/
  run.json          the single source of truth (schema_version)
  checklist.md      generated from run.json, for reading
  evidence/         recordings, screenshots, command logs
  report.md         generated
```

`.vibe-sanity/` is added to `.gitignore` by default. `~/.config/vibe-sanity/local.md` can still move it.

`run.json` holds: `schema_version`, the commit and whether the tree was dirty, the roles and whether they ran separately, the items (with section, risk rank, origin: `review` / `found-in-review` / `found-while-verifying`), statuses, evidence, the "Not covered" list, and the person's page state. The schema lives in this repo and stays the source of truth for any future dashboard or server (separate repo).

## Commit marks

- Each run records `HEAD` and whether there were uncommitted changes.
- An item verified on an older commit than the current `HEAD` shows **"checked on <sha>"**.
- A run on a dirty tree shows **"uncommitted changes"** on every item verified while dirty.

## Enforcement

An agent with a shell can edit any file directly, so rules in the skill text are not enough. `report` and `serve` validate the whole `run.json` every time and refuse to produce a report or page from an invalid file, listing every problem. Today `parseResults` in `page/checklist.ts` only checks types; it grows into this validator.

## The report

One page, markdown (for a PR) and HTML (the served page). Counts come from `run.json`, never from text the agent wrote. Sections, in order, all mandatory:

1. **Verdict line:** counts by status, commit, dirty flag, "roles run separately" or not.
2. **Failed** (including "Found in review" and "Found while verifying").
3. **Needs a person** (`needs_human`, `blocked`, `covered`).
4. **Passed**, each with one line of what was seen and a link to evidence.
5. **Not covered (lower risk)**: the reviewer's dropped checks. Never empty without saying "none".
6. **Skipped**, with reasons.

## Commands

All plain Node, as today (`page/cli.ts` grows; the runner stays in `runner/`):

- `init` creates the run folder for the current branch and commit.
- `run -- <command>` captures command evidence.
- `serve` validates, then serves the interactive page (as today).
- `render` / `report` validates, then writes the report.
- `share` (phase 2) posts the report to the PR.

## Security

- The `serve` server listens on 127.0.0.1 (as today) and must also:
  - accept only `Host: 127.0.0.1:<port>` or `localhost:<port>`, so DNS rebinding fails;
  - require a same-origin `Origin` on every request that isn't `GET`, so another site can't `POST /finish`, `PUT /state` or `POST /media/<n>`.
  This is a known bug in the current server; it is fixed first, with tests.
- It serves only the files `run.json` names, from inside the run folder.
- **Secret redaction:** before saving, `run` output, HTTP evidence and notes are scanned for common token patterns and `Authorization` / `Cookie` headers, which are replaced with `[redacted]`. Recordings can't be redacted; the skill tells agents to use test accounts and test data.

## Sharing through GitHub (phase 2)

- `share` posts or updates **one** PR comment (found by a hidden marker), never one per item.
- It doesn't touch the current branch or uncommitted work.
- Evidence files are not uploaded from public repos unless a flag says so; text only by default.
- PRs from forks fall back to text only.

## Trust limits

The tool checks that evidence exists, has the right kind, and hasn't changed since the run. It can't prove the evidence shows what the agent says it shows. Separate roles, recordings with click marks and a person's ticks make lying harder, not impossible. The README says this plainly.

## Self-hosting (phase 3, only if asked for)

Unchanged from the draft: one container, one data folder, a token for writers, reads behind the team's VPN or proxy, labelled experimental. It goes in a separate repo and reads the `run.json` schema from this one.

## What it can test

- HTTP backends.
- Web apps through Playwright, with a fresh browser profile. The agent starts the dev server itself.
- Tauri apps, through a debug-only bridge that `runner/setup.ts` adds on its own branch.
- Not Electron, native desktop or mobile apps (yet).
- Recordings need ffmpeg.

## Phases

### Phase 0: fixes (before anything else)

- [x] `serve` checks Host and Origin, with tests.
- [x] Clean-install test from a fresh clone, with an isolated Claude config and HOME.

### Phase 1: local

- [x] SKILL.md runs reviewer, then verifier, then the person, after the work.
- [x] Statuses `blocked` and `needs_human`; `covered` kept.
- [x] `run.json` with `schema_version`, in `.vibe-sanity/runs/`.
- [x] `pass` / `fail` without valid evidence is rejected by `serve` and `report`.
- [x] Evidence has origin, commit and sha256.
- [x] Items checked on an older commit or a dirty tree are marked.
- [x] `run -- <command>` and secret redaction.
- [x] The report has every mandatory section, counts from saved data.
- [x] A new user can install it and produce a report from the README alone.

### Phase 2: GitHub sharing

- [x] Running `share` twice leaves one updated comment.
- [x] Branch and uncommitted work untouched.
- [x] Public repos upload no evidence files without the flag; forks get text only.
- [ ] README has a demo GIF and a real example report.

**Public launch** after phase 2, once used on 5 to 10 real PRs.

## Testing

Automated tests for every enforced rule: status requirements, evidence rules, sha256 mismatch, outdated commits, path restrictions, Host/Origin checks, report counts, and the `share` comment update (against a throwaway repo). Then use vibe-sanity on its own PRs.

## Decided

- Name: vibe-sanity. License: MIT (already).
- Checklist after the work, not before. No approval wait, no lock.
- Supported agents at launch: Claude Code (plugin), plus Codex, Cursor and Gemini through the plain SKILL.md.
- Code first; non-code work is out of scope for now.

## Open questions for the owner

1. Should `.vibe-sanity/` be gitignored by default, or should teams be able to commit runs? **Answered** by the check-history spec (`docs/superpowers/specs/2026-12-21-check-history-design.md`): saved runs live in a local store outside the repo, with no repo changes.
2. Is 5 to 12 items the right range, or should it scale with diff size?
3. Should a "Found in review" item the verifier can't reproduce become `pass`, or a new status such as `not_reproduced`?
4. Who starts the reviewer: the implementer automatically when it thinks it's done, or only when the person asks?
