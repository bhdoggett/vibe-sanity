# Master Checklist Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A curated, long-lived master checklist per app (possibly spanning several repos) that can join any vibe-sanity run, always runs fresh, only passes against known clean commits, and grows by promotion from PR runs and by an agent-drafted first list.

**Architecture:** A new `page/master.ts` owns the master file (types, validation, stable writing, finding it, the local link file). `page/master-commands.ts` holds the `master` subcommands. `init --master` copies master items into `run.json`; the start (ids, wording, repo commits) is kept in the history store, and `page/master-check.ts` enforces the five rules wherever carried items are checked today. The page and report gain a Master badge, a master summary, and a "Promote to master checklist" group.

**Tech Stack:** TypeScript run directly by Node 22.18+, `node:test`, no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-master-checklist-design.md`

## Global Constraints

- Plain Node 22.18 or later, no dependencies, like the rest of `page/`. All new code is `.ts` under `plugins/vibe-sanity/skills/vibe-sanity/page/` (call it `page/`).
- Tests: `node --test 'plugins/vibe-sanity/skills/vibe-sanity/*/*.test.ts'` from the repo root. No test writes to the real history store (`VIBE_SANITY_DATA` set to a temp dir) or real config (`VIBE_SANITY_CONFIG` set to a temp dir).
- Master file default: `vibe-sanity.master.json` at the repo root. `schema_version: 1`. Written with two-space indent, stable key order, trailing newline.
- Link file: `$VIBE_SANITY_CONFIG/masters.json`, else `$XDG_CONFIG_HOME/vibe-sanity/masters.json`, else `~/.config/vibe-sanity/masters.json`.
- New item origin `master`; page and report label it "Master".
- `run.json` stays `schema_version: 1`; every new field is optional, so existing run files stay valid.
- PR runs keep the 5-to-12 cap (it is a reviewer instruction, not code); master items have no cap.
- Rule 5 interpretation for the run's own repo: its HEAD moves in fix rounds, so for that repo "known, clean, unchanged" means the item's newest evidence was taken clean on the current HEAD (no `olderCommit`, no `dirty` in `commitMark`). For every other repo it means the checkout recorded at `init` was clean and its HEAD still equals the recorded commit.
- Prose written for people (help text, SKILL.md, roles, README) follows the repo's existing plain style.

## Review Focus

1. **The same repo written as ssh and https remotes** (`git@github.com:a/b.git` vs `https://github.com/a/b`): must match as one repo in `findMaster`, `repos[]` and the link file. Test in Task 1.
2. **Pressing Done twice, or Done then `master promote`:** a candidate is written to the master file once. Test in Task 8.
3. **The master file edited, or replaced, while a run is open:** rule 4 compares with the start recorded at `init`, not the live file; validate does not fail because the file changed. Test in Task 5.
4. **Another repo's checkout gets a commit mid-run:** master items using it are refused as pass until `master refresh`; items not using it are unaffected. Test in Task 5.
5. **A broken master file** (bad JSON, duplicate ids, item `repo` not in `repos`, multi-repo item without `repo`): `init --master` refuses before making any folder and lists every problem. Test in Task 4.

---

### Task 1: The master file module

**Files:**
- Create: `page/master.ts`
- Test: `page/master.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const MASTER_FILE = "vibe-sanity.master.json";
  export interface MasterRepo { name: string; remote?: string }
  export interface MasterAdded { on: string; from: string; pr?: number }   // from: "bootstrap" | "manual" | <run folder name>
  export interface MasterItem { id: string; text: string; steps?: string[]; surface?: Surface; risk?: "high"|"medium"|"low";
    repo?: string; uses?: string[]; paths?: string[]; added: MasterAdded }
  export interface MasterArea { heading: string; note?: string; items: MasterItem[] }
  export interface MasterFile { schema_version: 1; app: string; repos: MasterRepo[]; areas: MasterArea[]; not_covered?: string[] }
  export function validateMaster(raw: unknown): string[];
  export function readMaster(path: string): MasterFile;            // throws listing every problem
  export function writeMaster(path: string, m: MasterFile): void;  // stable order, 2-space, "\n"
  export function masterItems(m: MasterFile): { area: string; item: MasterItem }[];
  export function normalizeRemote(url: string): string;            // "github.com/a/b"
  export function configDir(env?: NodeJS.ProcessEnv): string;
  export interface LinkFile { masters: Record<string, string>; checkouts: Record<string, string> }  // keyed by normalized remote
  export function readLinks(env?): LinkFile;  export function writeLinks(l: LinkFile, env?): void;
  export function findMaster(root: string, opts: { flag?: string; env?: NodeJS.ProcessEnv }): string | null;
  export function repoNameFor(m: MasterFile, root: string): string | null;  // which repos[] entry this checkout is
  ```

- [ ] **Step 1: Write the failing tests** in `page/master.test.ts`:
  - `validateMaster accepts the spec example` (copy the JSON from the spec's "The master file"): `[]`.
  - `validateMaster lists every problem`: a file with a duplicate id, an item whose `repo` is not in `repos`, a two-repo file with an item lacking `repo`, a `uses` naming an unknown repo, an item with `status` or `evidence`, and a bad id → six problems, each starting `item <id>:`.
  - `writeMaster is stable`: write, read, write again → byte-identical; keys of an item in the order `id, text, steps, surface, risk, repo, uses, paths, added`.
  - `normalizeRemote matches ssh and https`: `git@github.com:a/b.git`, `https://github.com/a/b`, `ssh://git@github.com/a/b.git`, `https://user:tok@github.com/a/b.git/` all → `github.com/a/b`.
  - `findMaster order`: flag wins; else `vibe-sanity.master.json` at root; else the link file entry for the repo's normalized origin; else `null`. Uses a temp repo with an origin remote and `VIBE_SANITY_CONFIG` set to a temp dir.
  - `repoNameFor`: matches by normalized remote; a one-entry `repos` with no `remote` matches any checkout; no match → `null`.

- [ ] **Step 2: Run** `node --test plugins/vibe-sanity/skills/vibe-sanity/page/master.test.ts` — expect FAIL (module not found).

- [ ] **Step 3: Implement `page/master.ts`.** Reuse `ID` rules and `SURFACES` from `run.ts` (export `ID` if not already). `normalizeRemote`: strip scheme, credentials, `git@host:` → `host/`, trailing `.git` and `/`, lowercase the host.

- [ ] **Step 4: Run** the same command — expect PASS.

- [ ] **Step 5: Commit** `git commit -m "Add the master checklist file: format, validation, finding it"`.

---

### Task 2: `master` commands for the file

**Files:**
- Create: `page/master-commands.ts`
- Modify: `page/cli.ts` (help comment, `VALUED` gains `master`, `app`, `area`, `uses`, `paths`, `checkout`; `case "master"`)
- Test: `page/master-commands.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `export async function cmdMaster(args: Args, agent: string): Promise<number>` dispatching `find | link | add | remove | list | render | validate` (later tasks add `init`, `review`, `promote`, `refresh`). `export function masterMarkdown(m: MasterFile): string`.

Behaviour:
- `find [--master <path>]`: prints the path and `(<n> items)` on stderr, exit 0; prints nothing, exit 0, when none.
- `link <path> [--checkout]`: records `masters[remote(this repo)] = abs path`. With `--checkout`, also `checkouts[remote(this repo)] = repo root`. `link --checkout` with no path records only the checkout. Errors when the repo has no origin.
- `add --area <h> --id <id> --text <t> [--surface] [--risk] [--repo] [--uses a,b] [--paths a,b] [--steps ...]`: `added: { on: <today>, from: "manual" }`; creates the area at the end if new; refuses a used id.
- `remove <id>`, `list` (one line per item: `area · id · text`), `render [--output <md>]`, `validate`.
- Every subcommand takes `--master <path>`; without a file found, all but `find` and `link` exit 1 with `No master checklist found; run master init or pass --master <path>`.

- [ ] **Step 1: Write the failing tests** (spawn the CLI like `commands.test.ts`, with temp `VIBE_SANITY_DATA` and `VIBE_SANITY_CONFIG`):
  - `master find prints nothing without a file`; `... prints the root file`.
  - `master link lets a second repo find the file`: repo B with origin, `link <A>/vibe-sanity.master.json` → `find` in B prints that path.
  - `master add then remove round-trips`: file bytes equal the original after add+remove.
  - `master add refuses a used id` (exit 1, message names the id).
  - `master render prints areas as headings and items as bullets with steps`.

- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `page/master-commands.ts` and wire `cli.ts`.
- [ ] **Step 4: Run** — expect PASS, and the whole suite still passes.
- [ ] **Step 5: Commit** `"Add master find, link, add, remove, list, render and validate"`.

---

### Task 3: Run schema for master items

**Files:**
- Modify: `page/run.ts` (types, `ITEM_ORIGINS`, `validateRun`, `ORIGIN_LABEL`)
- Modify: `page/history.ts` (store methods)
- Test: `page/run.test.ts`, `page/history.test.ts`

**Interfaces:**
- Produces:
  ```ts
  ITEM_ORIGINS = ["review", "found-in-review", "found-while-verifying", "master"]
  RunItem += { repo?: string; uses?: string[]; master_candidate?: { area: string; reason: string } }
  Retired += { steps?: string[]; surface?: Surface; risk?: "high"|"medium"|"low"; paths?: string[] }  // kept so a merged PR check can be collected back
  interface MasterRepoState { dir?: string; commit?: string; dirty?: boolean }   // empty = unknown
  Run += {
    master?: { path: string; sha256: string; app: string; ids: string[]; repo: string; repos: Record<string, MasterRepoState> };
    master_ref?: { path: string };
    promoted?: string[];     // ids of candidates already written to the master file
  }
  // history.ts
  export interface MasterStart { path: string; sha256: string; repo: string; repos: Record<string, MasterRepoState>;
    items: { id: string; text: string; steps?: string[]; repo?: string; uses?: string[] }[] }
  HistoryStore += { writeMasterStart(runName: string, s: MasterStart): void; readMasterStart(runName: string): MasterStart | undefined; removeMasterStart(runName: string): void }
  ```
  `run.master.repo` is the run's own repo's name in `repos`.

- [ ] **Step 1: Write the failing tests:**
  - `run.test.ts` `master fields validate`: a run with a `master` item, `master`, `master_ref`, `promoted`, `master_candidate` → `[]`; `master_candidate` without `area` → problem; `master` item with `carried` → `item <id>: a master item is never carried`.
  - `run.test.ts` `the page and report label master items`: `runToChecklist` item text starts `**Master:**`; `reportMarkdown` line starts `- **Master:**`.
  - `history.test.ts` `master start round-trips and is removable`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Store files: `starts/<run>.master.json` beside the release start (follow `writeStart`'s layout).
- [ ] **Step 4: Run** — PASS, whole suite green.
- [ ] **Step 5: Commit** `"Run format: master items, candidates and the master start"`.

---

### Task 4: `init --master`

**Files:**
- Create: `page/master-run.ts`
- Modify: `page/commands.ts` (`cmdInit`, `initRelease`)
- Test: `page/master-run.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3.
- Produces:
  ```ts
  export function masterSections(m: MasterFile): RunSection[];   // headings "Master: <area>", origin "master", evidence []
  export function repoStates(m: MasterFile, ownRoot: string, ownName: string, given: Record<string, string>, links: LinkFile): Record<string, MasterRepoState>;
  export function addMaster(run: Run, masterPath: string, root: string, given: Record<string,string>, env): { run: Run; start: MasterStart; unknown: string[] };
  ```
  `given` comes from repeated `--repo <name>=<dir>` (note: `init` already has `--repo <dir>`; a value containing `=` is a master repo mapping, anything else keeps today's meaning).

Behaviour of `init`:
- Always: when `findMaster` finds a file, set `run.master_ref = { path }` (no other effect).
- With `--master [<path>]`: read and validate the file first; any problem → exit 1, no folder made, every problem printed. `repoNameFor` null → exit 1: `this repo is not in <file>'s repos; add it`. Then append `masterSections` after the run's own sections (after the release sections for `--since`), set `run.master`, write the `MasterStart` to the store before `run.json` (same take-back-on-failure pattern as `initRelease`). Print `Master checklist: <n> items from <path>` and, per unknown or dirty repo, `  <name>: no known checkout; master items using it can't pass. Fix: master link --checkout in that repo, or --repo <name>=<dir>` (dirty: `has uncommitted changes; commit them, then init again`).
- A master id that collides with a run item id (only possible in a release run) gets `-master` appended in the run; the start records the original id as well as the run id.

- [ ] **Step 1: Failing tests** (temp repos A and B with origins, a two-repo master file in A):
  - `init --master copies every master item after the run's sections`: headings `Master: Sign in`, every item `origin: "master"`, no status, `run.master.ids` equals the file's ids.
  - `init --master records repo commits`: B passed with `--repo api=<B>` → `repos.api.commit` is B's HEAD, `dirty: false`; without it → `repos.api` is `{}` and stderr names `api`.
  - `init records master_ref without --master`, and adds no items.
  - `init --master refuses a broken master file and makes nothing` (Review Focus 5): duplicate ids + unknown repo → exit 1, both problems printed, no `.vibe-sanity/runs/*` folder, no master start in the store.
  - `init --since <ref> --master` has both release sections and master sections.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `"init --master: master items join the run, fresh, with repo commits recorded"`.

---

### Task 5: The five rules, and `master refresh`

**Files:**
- Create: `page/master-check.ts`
- Modify: `page/commands.ts` (`loadRunChecked`, `cmdValidate`, `cmdSet`: master problems join carried problems; `set <master item> pass|covered` refused under rule 5)
- Modify: `page/master-commands.ts` (`refresh`)
- Test: `page/master-check.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 4.
- Produces:
  ```ts
  export function masterProblems(dir: string, run: Run, store: HistoryStore, root: string): string[];
  export function blockedRepos(run: Run, item: RunItem, root: string): string[];  // names of the item's repos failing rule 5; [] when it may pass
  ```
  `blockedRepos` is used by `validate` (refusing `pass`/`covered`) and by the report (Task 7) for a person's tick.

Rules (from the spec, run with `run.master` only):
1. Every start id is in the run as a `master` item. Problem: `master item <id> is missing from the run; master items can't be removed or merged away`.
2. No `master` item has `carried` (also in Task 3's schema check).
3. Every evidence entry on a `master` item has a `commit` that is the run's commit or a descendant of it in this repo (fix rounds), never a commit from before the run. Problem names the item and commit.
4. `text` and `steps` equal the start's. Problem: `master item <id>: wording differs from the master checklist; edit the master file, not the run`.
5. `pass`/`covered` only when `blockedRepos` is empty. Problem: `master item <id>: can't pass: repo api <unknown|had uncommitted changes|moved from abc1234 to def5678>; <fix>`.

Without a master start in the store: rule 1 and 4 are checked against `run.master.ids` and the run's own text (no wording check), and the report line "master checklist start not found in history; the check was weaker" is produced (Task 7 shows it; expose `masterStartMissing(dir, run): boolean`).

`master refresh <run>`: re-records `run.master.repos` for every other repo (same sources as init), updates the store's start, and clears `status`, `note` and `evidence` of every master item using a repo whose commit changed, printing their ids.

- [ ] **Step 1: Failing tests:**
  - `a full master run passes validate` (all master items pass with evidence on the run's commit, B known and clean).
  - `a master item deleted from run.json is a problem` (rule 1).
  - `a master item moved into retired is still a problem` (rule 1).
  - `softened wording is refused` (rule 4).
  - `editing the master file mid-run does not break validate` (Review Focus 3): change an item's text in the file after init → no problem.
  - `evidence copied from an older commit is refused` (rule 3).
  - `pass with an unknown repo is refused, and set refuses it too` (rule 5): exit 1, message names `api`.
  - `a commit in the other repo blocks only the items using it, and refresh clears them` (Review Focus 4).
  - `a dirty own-repo pass is refused` (rule 5, own repo).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS; whole suite green (non-master runs unaffected).
- [ ] **Step 5: Commit** `"Enforce the master rules: complete, fresh, unchanged wording, known commits"`.

---

### Task 6: Release runs and master items

**Files:**
- Modify: `page/release.ts` (`buildRelease`)
- Test: `page/release.test.ts`

**Interfaces:**
- Consumes: Task 3 (`origin: "master"`, `Retired` extra fields).

Behaviour: skip saved items with `origin: "master"`. For each saved `retired` entry with `merged_into` naming a master id of that saved run (`run.master.ids`) and with the copied fields, add it back to its PR section as a normal item, no status, never carried, and into the start's `checks` with `carried: false`.

- [ ] **Step 1: Failing tests:** `master items in saved runs are not collected`; `a PR check merged into a master item is collected back without a status`.
- [ ] **Step 2–4:** run FAIL, implement, run PASS.
- [ ] **Step 5: Commit** `"Release runs: never collect master items; bring back PR checks merged into them"`.

---

### Task 7: Page and report

**Files:**
- Modify: `page/run.ts` (`runToChecklist`, `buildReport`, `reportMarkdown`)
- Modify: `page/checklist.ts` (`Checklist.promote`, render the group, client state)
- Modify: `page/page.css`
- Test: `page/run.test.ts`, `page/checklist.test.ts`

**Interfaces:**
- Consumes: Task 5 `blockedRepos`, `masterStartMissing`.
- Produces: `Checklist += { promote?: { id: string; text: string; area: string; reason: string }[] }`. Ticks on the page save in the normal page state under key `promote:<id>` as `{ done: true }`; `buildReport` and `pageStateForRun` ignore keys starting `promote:`.

Behaviour:
- Master sections render as today, items labelled Master (Task 3).
- `buildReport(run, state, head, headDirty, opts)` gains `opts.blocked?: (item) => string[]`. A master item a person ticked done but with blocked repos lands in `needs_person` with `decidedBy` `person: checked, but repo api <reason>`. A verifier pass can't exist there (validate refuses it).
- Report: after the bold summary, when `run.master`: `Master checklist (<app>): <p> of <n> passed, <f> failed, <h> need a person.` Then `Master file \`<path>\` (sha256 \`<first 12>\`); repos: web \`abc1234\`, api \`def5678\` (or api unknown)`. Plus the weaker-check line when the start is missing.
- Page: a collapsed-by-default-off group "Promote to master checklist (<n>)" after the sections, each candidate with an unticked box, its area and reason. Only when the run has candidates and `run.master_ref` or `run.master`.
- `runToChecklist` fills `promote` from items with `master_candidate` whose id is not in `run.promoted`.

- [ ] **Step 1: Failing tests:**
  - `report counts master items and names repo commits`.
  - `a person's tick on a blocked master item needs a person` (unknown repo).
  - `promotion ticks don't change the report`: state with `promote:x` → same counts.
  - `checklist.test.ts`: `renderHtml shows the promote group with unticked boxes`, asserting `data-promote="x"` and the reason text; and no group when `promote` is empty.
- [ ] **Step 2–4:** run FAIL, implement, run PASS. Then serve a hand-made run with `--no-open` and check the group in a browser (screenshot), since the client script can't be unit-tested.
- [ ] **Step 5: Commit** `"Page and report: master summary, repo commits, promotion group"`.

---

### Task 8: Promotion

**Files:**
- Modify: `page/master-run.ts` (`promote`)
- Modify: `page/commands.ts` (`serveRun` save on finish)
- Modify: `page/master-commands.ts` (`promote <run>`)
- Test: `page/master-run.test.ts`

**Interfaces:**
- Produces: `export function promote(dir: string, run: Run, state: PageState, masterPath: string, root: string): { added: string[] }` — appends ticked candidates not in `run.promoted`, updates `run.promoted` in `run.json`, writes the master file with `writeMaster`.

Behaviour (spec, "On Done"): area created if new; `origin`, `status`, `note`, `evidence`, `carried`, `master_candidate` dropped; `repo` = `run.master?.repo ?? repoNameFor(...)`; `added = { on: today, from: <run folder name>, pr? }` (pr from `openPrNumber` when serve already has it; omitted otherwise); id collision → `<id>-<slug(branch)>`, then `-2`, `-3`. Prints `Added <n> checks to <path>: <ids>. The master checklist changed in <repo>; commit it there.` Never creates the master file: with no file at `master_ref.path`, print why and add nothing.

- [ ] **Step 1: Failing tests:**
  - `ticked candidates are appended under their area` (new area created; fields dropped).
  - `promote twice adds nothing the second time` (Review Focus 2).
  - `an id collision gets the branch suffix`.
  - `promote never creates a master file`.
  - `Done on the page promotes`: drive `serve --no-open` via HTTP (`PUT /state` with `promote:x`, `POST /finish`) as `server.test.ts` does; master file gains the item.
- [ ] **Step 2–4:** run FAIL, implement, run PASS.
- [ ] **Step 5: Commit** `"Promote ticked candidates to the master checklist on Done"`.

---

### Task 9: First list: `master init`, `master review`, cartographer role

**Files:**
- Modify: `page/master-commands.ts` (`init`, `review`)
- Create: `roles/cartographer.md`
- Test: `page/master-commands.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 7 (page), `servePage` from `server.ts`.
- `master init --app <name> [--repo <name>=<dir> ...] [--output <path>]`: refuses if the master file already exists. Writes `<output minus .json>.draft.json` (default `<root>/vibe-sanity.master.draft.json`) with `app`, `repos` (this repo named by `repoName(root)` plus each `--repo`, remotes from their origins), `areas: []`, `not_covered: []`. Prints the draft path and the dirs of every repo.
- `master review <draft> [--no-open]`: validates the draft (`validateMaster`, with `added.from` required to be `bootstrap`), serves it with `servePage`: one section per area, every item started done (`seeded: false`, so it is the person's choice), `not_covered` shown. On Done: kept items (still done) written to the final path with `writeMaster`, draft deleted, prints counts kept and dropped. On timeout: nothing written, draft kept.
- `roles/cartographer.md`: the spec's "The first list" bullets as the role's instructions, in the style of `roles/reviewer.md`: what to read in each repo, one clear check per major function, `paths`, `repo`, `uses`, `added.from: "bootstrap"`, `not_covered`, then `master validate --master <draft>` must pass, and stop.

- [ ] **Step 1: Failing tests:** `master init writes a draft with repos and refuses when the file exists`; `master review keeps only ticked items` (serve with `--no-open`, untick one via `PUT /state`, `POST /finish`; final file lacks it, draft gone); `master review on timeout writes nothing` (`--timeout-hours 0.0001`).
- [ ] **Step 2–4:** run FAIL, implement, run PASS.
- [ ] **Step 5: Commit** `"First master list: draft, cartographer role, person review"`.

---

### Task 10: Skill, roles and docs

**Files:**
- Modify: `SKILL.md`, `roles/reviewer.md`, `roles/verifier.md`, `README.md`, `page/cli.ts` help comment

Content (plain style, no new jargon):
- `SKILL.md` step 1 (Prepare): before `init`, run `$CLI master find`. If it prints a path, ask the person every time whether to run the master checklist too (name the item count); never assume. Yes → `init --master`. For a multi-repo app, `how_to_run` must bring up every repo the master items use, and each other repo needs a known checkout (`master link --checkout` there, or `--repo <name>=<dir>`). Step 2: give the reviewer the master file path when one was found. Step 4: after a commit in another repo, `master refresh <run>`. New "Master checklist" section: what it is, the first list (`master init` → cartographer sub-agent with `roles/cartographer.md` → `master review`), promotion on Done, the commands list.
- `roles/reviewer.md`: "Master checklist" section: read master items; on overlap retire your own item into the master one with `merged_into` and copy its `steps`, `surface`, `risk`, `paths` into the retired entry; never edit or remove a master item; flag `master_candidate` (area + reason) for checks of a major app function not already in the list, only when a master file was given.
- `roles/verifier.md`: master items run like any other; a pass needs every repo it uses known and clean; if `set` refuses for a repo, report it, don't work around it.
- `README.md`: a short "Master checklist" section.

- [ ] **Step 1:** write the changes.
- [ ] **Step 2:** run the whole suite — PASS; `node page/cli.ts` prints help including every `master` command.
- [ ] **Step 3: Commit** `"Docs: the master checklist in the skill, roles and README"`.
