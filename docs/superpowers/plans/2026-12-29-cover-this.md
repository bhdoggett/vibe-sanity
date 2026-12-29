# "Cover this" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a person mark Not covered entries on a run's page as wanted, and hand them to the agent.

**Architecture:** Marks are page state under `cover:<keyId(text)>`, following the `promote:` pattern. `run.ts` resolves them against `run.not_covered` in one function that the report and `serve` both use.

**Tech Stack:** TypeScript run directly by Node, `node:test`, plain CSS.

**Spec:** `docs/superpowers/specs/2026-12-29-cover-this-design.md`

## Global Constraints

- Node 22.18 or later; no new dependencies.
- Exact copy: "Cover this", "Will cover", "Requested, not covered yet".
- Marks change no progress count, status or bucket.
- Only run pages get toggles. `not_covered` stays `string[]`.
- Paths below are relative to `plugins/vibe-sanity/skills/vibe-sanity/`.
- Tests: `node --test 'plugins/vibe-sanity/skills/vibe-sanity/*/*.test.ts'` from the repo root.

## Review Focus

- Entry removed or reworded after it was marked: the mark is ignored everywhere (Task 1).
- Old position-keyed page state beside a `cover:` key: both survive the mapping (Task 1).
- Note with line breaks or a secret: one line, redacted, in the report and in `serve` output (Task 1).
- Serving times out instead of Send: marked entries are still printed (Task 2).
- Toggle turned off after a note was typed: not requested; the note returns when it is turned on again (Task 3).

---

### Task 1: Resolve marks and report them

**Files:** Modify `page/run.ts`, `page/checklist.ts`. Test `page/run.test.ts`.

**Interfaces:**
- Consumes: `keyId(key: string): string` from `checklist.ts`.
- Produces: `coverKey(text: string): string` in `checklist.ts`, returning `cover:` + `keyId(text)`; `coverRequests(run: Run, state: PageState): { text: string; note?: string }[]` in `run.ts`, in `not_covered` order; `requested` with that type on `Report`, set by `buildReport`.

- [ ] **Step 1: Write failing tests**
  - `coverRequests`: with `not_covered: ["A", "B"]` and state `{ [coverKey("B")]: { done: true, note: "x\ny" }, [coverKey("gone")]: { done: true } }`, equals `[{ text: "B", note: "x y" }]`; `{ done: false, note: "x" }` on A gives `[]`.
  - `pageStateForRun`: `{ "0.0": { done: true }, [coverKey("A")]: { done: true } }` maps `0.0` to the item's id and keeps the cover key.
  - `reportMarkdown`: has `### Requested, not covered yet (1)` with B and its redacted note, then `### Not covered (lower risk) (1)` with only A. With no marks the first heading is absent. `counts` is the same with and without marks.
- [ ] **Step 2: Run them; expect FAIL** (`coverKey` is not exported)
- [ ] **Step 3: Implement.** `pageStateForRun` exempts both prefixes. The total line stays `N not covered` and adds ` (M requested)` when M > 0. Notes print as `: <note>` after the text.
- [ ] **Step 4: Run all tests; expect PASS**
- [ ] **Step 5: Commit** "Report Not covered entries a person asked for"

### Task 2: Tell the agent

**Files:** Modify `page/commands.ts` (end of `serveRun`), `SKILL.md` (section 5), `roles/reviewer.md` (section 2). Test `page/commands.test.ts`.

**Interfaces:**
- Consumes: `Report.requested`.
- Produces: `requestedLines(requested: Report["requested"]): string[]` in `commands.ts`; `[]` when none.

- [ ] **Step 1: Write failing tests.** For `[{ text: "B", note: "x" }]` the lines are `Requested, not covered yet (1): turn these into checks, verify them, then serve this run again.` and `- B: x`. A serve that times out with a mark in `page-state.json` prints them too.
- [ ] **Step 2: Run them; expect FAIL**
- [ ] **Step 3: Implement.** Print after `serveSummary`, for both `done` and a timeout, with text and note redacted.
- [ ] **Step 4: Document.** `SKILL.md`: send the reviewer back with the requested entries, then the verifier with the new ids, raise `rounds`, serve again. `reviewer.md`: write each as an item per section 3, using the note, remove its line from `not_covered`; these sit outside the 5 to 12 cap; change no other item.
- [ ] **Step 5: Run all tests; expect PASS, then commit** "Hand requested checks to the agent when serving ends"

### Task 3: The toggle on the page

**Files:** Modify `page/checklist.ts` (`Checklist`, `renderNotCovered`, page script), `page/page.css`, `page/run.ts` (`runToChecklist`). Test `page/checklist.test.ts`.

**Interfaces:**
- Consumes: `coverKey`.
- Produces: `coverable?: boolean` on `Checklist`, set to `true` only by `runToChecklist`; `li[data-cover="<coverKey>"]` holding `button.cover-toggle[aria-pressed]` and `textarea.cover-note`.

- [ ] **Step 1: Write failing tests.** With `coverable: true` the HTML has one `data-cover` per entry and the text "Cover this"; without it there is no `data-cover=`. `runToChecklist` sets `coverable`; `masterChecklist` and `draftChecklist` do not.
- [ ] **Step 2: Run them; expect FAIL**
- [ ] **Step 3: Implement.** Toggling keeps `note` and flips `done`; the note field shows only when on. The summary shows `N to cover` when N > 0. Copy results adds a `### Requested, not covered yet` block with notes. Give the button a fixed minimum width so the label change does not move the text.
- [ ] **Step 4: Run all tests; expect PASS**
- [ ] **Step 5: Check in a real browser** on a scratch run: mark two entries, add a note, reload (marks stay), turn one off and on (note returns), confirm the tally is unchanged, press Send, and confirm `serve` prints the marked entries. Check light, dark and a 400px width.
- [ ] **Step 6: Commit** "Mark Not covered entries to be covered"
