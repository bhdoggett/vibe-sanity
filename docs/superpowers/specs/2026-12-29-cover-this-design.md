# "Cover this" on Not covered entries

**Status:** approved by Ben on 2026-12-29.

## Why

The reviewer lists lower-risk checks it left out under "Not covered". On the
page that list is plain text, so a person who wants one covered has to retype
it in chat. They should be able to mark it on the page and send it to the
agent with everything else.

## Design

- **Page:** on a run's page, each Not covered entry gets a "Cover this" toggle
  ("Will cover" when on) and, when on, an optional note. It is a toggle and
  not a checkbox because a tick on this page means "tested". The summary shows
  how many are marked, and the list starts open when any are.
- **Outside the go/no-go:** marks are not checks. They change no progress
  count, status or bucket.
- **State:** saved in `page-state.json` under `cover:<id>`, as
  `{ done: true, note? }`, like `promote:<id>`. The id is a hash of the entry's
  text, so `not_covered` stays a list of strings. A mark whose entry is gone or
  reworded is ignored.
- **Send:** when serving ends, `serve` prints the marked entries and notes.
  `report.md` lists them under "Requested, not covered yet" and leaves them out
  of "Not covered (lower risk)".
- **Agent:** `SKILL.md` says to send the reviewer back to turn each requested
  entry into a normal item and remove it from `not_covered`, then the verifier
  to run the new items, then to serve the run again. Existing ticks stay.
- **Copy results:** includes the marked entries, so a page rendered without a
  server can hand them over too.

## Not included

Master drafts, the master list view and markdown checklists keep plain text.
Marks do not carry over to a later run.

## Approaches

1. **Mark, then send in one batch (chosen).** The reviewer writes a proper
   check, with steps, surface and risk.
2. **The page adds the check to the run itself.** Instant, but the check has
   no steps, surface or risk, and it skips the reviewer.
3. **The agent starts on each click.** Faster, but the run changes while the
   person is still ticking.

## Constraints

Builds on `bhdoggett/master-sanity-check`, which has the `promote:` keys, and
merges after it. No new dependencies; Node 22.18 or later.
