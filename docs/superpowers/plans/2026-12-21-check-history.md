# Check history and release runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep every run's checks, results and evidence in a local store, and let `init --since <ref>` start a release run from the PR runs in a range, carrying results over only when the tool confirms nothing under a check's paths changed.

**Architecture:** Five new focused modules in `page/`: `history.ts` (the store, behind a `HistoryStore` interface), `prhost.ts` (GitHub and Bitbucket Cloud behind a `PrHost` interface), `carry.ts` (the carry-over rule and its enforcement against the store), `release.ts` (finding source runs and building the release run), plus git helpers in `git.ts`. `run.ts` gains schema fields and report groups; `commands.ts`/`cli.ts` gain `init --since`, `history`, auto-save and a store-checked load.

**Tech Stack:** TypeScript run directly by Node 22.18+ (type stripping), `node:test`, `node:assert/strict`, `git`, optional `gh`, Node's global `fetch`. No packages.

**Spec:** `docs/superpowers/specs/2026-12-21-check-history-design.md`. Read it before any task.

All paths below are relative to `plugins/vibe-sanity/skills/vibe-sanity/` unless they start with `docs/` or `plugins/`. Run tests from that folder.

## Global Constraints

- Plain Node 22.18 or later; no dependencies; `.ts` files run as they are (no enums, no namespaces, no parameter properties: type stripping only).
- `git` is required. A PR host is optional: GitHub through `gh` (binary overridable with `VIBE_SANITY_GH`), Bitbucket Cloud through `https://api.bitbucket.org/2.0` (overridable with `VIBE_SANITY_BITBUCKET_API`, for tests).
- Nothing is ever written to the user's repo outside `.vibe-sanity/` (which ignores itself). No `.gitignore` edits, no refs pushed.
- Store location: `$VIBE_SANITY_DATA`, else `$XDG_DATA_HOME/vibe-sanity`, else `~/.local/share/vibe-sanity`; per repo `repos/<repo id>/`; repo id = the first (sorted) of `git rev-list --max-parents=0 HEAD`.
- Bitbucket email: `VIBE_SANITY_BITBUCKET_EMAIL`, else `BITBUCKET_EMAIL`, else `BB_EMAIL`. Token: `VIBE_SANITY_BITBUCKET_TOKEN`, else `BITBUCKET_API_TOKEN`, else on macOS the keychain item `bitbucket-api-token` (`security find-generic-password -s bitbucket-api-token -w`). `VIBE_SANITY_NO_KEYCHAIN=1` skips the keychain (tests).
- The token is only ever sent in an `Authorization` header from `fetch`. Never in argv, a file, a log, a run folder, the store, or an error message.
- Carry-over leans to running again: any doubt, missing data or error means the check is not carried.
- Existing evidence rules are unchanged. Reading `schema_version: 1` run files keeps working; new fields are optional. This plan keeps `schema_version` at 1 (builder's call in the spec; additive optional fields need no bump).
- Prose in docs and messages follows the repo's style: plain, short sentences, no jargon.
- Full suite: `node --test 'plugins/vibe-sanity/skills/vibe-sanity/*/*.test.ts'` from the repo root must pass after every task.

## Review Focus

1. **A Bitbucket short merge hash that matches more than one commit in the range** → that PR is treated as unmatched (listed by `init`), never matched to a guessed commit. Test in Task 5.
2. **`--since` names a ref that doesn't exist, or isn't an ancestor of HEAD** → `init` exits 1 with a message naming the ref; no run folder is created. Test in Task 7.
3. **The store can't be written (read-only folder)** → `report` still writes `report.md` and exits 0, printing a one-line warning that the run wasn't saved; `serve`'s Done still finishes. Test in Task 4.
4. **A saved check whose evidence file was pruned or is missing in the store** → the check is copied in to be run again, not carried, and `init` doesn't crash. Test in Task 7.
5. **Bitbucket returns 401/403 or a page fails mid-pagination** → `init` falls back to git history and says "Bitbucket: <status>; matched from git history", with no token or email in the output. Test in Task 5.

---

### Task 1: Schema fields and their validation

**Files:**
- Modify: `page/run.ts` (types near lines 32–120, `validateRun` at ~141)
- Test: `page/run.test.ts`

**Interfaces:**
- Produces (in `run.ts`):
  - `EVIDENCE_KINDS` gains `"person"`; `EVIDENCE_ORIGINS` gains `"person"`.
  - `RunItem.paths?: string[]`; `RunItem.carried?: Carried` where `export interface Carried { run: string; branch: string; pr?: number; commit: string }`.
  - `Run.since?: string`; `Run.retired?: Retired[]` where `export interface Retired { id: string; text: string; reason: string; merged_into?: string }`.
  - `ValidateOptions.snapshot?: boolean` (true when validating a store snapshot).

- [ ] **Step 1: Write the failing tests** in `run.test.ts`:

```ts
test("paths, carried, since and retired are checked for shape", () => {
  const ok = makeRun([item("a", { paths: ["src/a.ts", "src/b/**"] })], { since: "v0.24.0", retired: [{ id: "old", text: "Old check", reason: "feature removed" }] });
  assert.deepEqual(validateRun(ok, { dir: runDirWith(), files: false }), []);
  const bad = makeRun([item("a", { paths: [""] as any, carried: { run: "", branch: "x", commit: "nope" } as any })], { since: "" as any, retired: [{ id: "x" }] as any });
  const p = validateRun(bad, { dir: runDirWith(), files: false });
  assert.ok(p.some((x) => x.startsWith("item a: paths must be")));
  assert.ok(p.some((x) => x.startsWith("item a: carried")));
  assert.ok(p.some((x) => x.startsWith("run: since")));
  assert.ok(p.some((x) => x.startsWith("run: retired")));
});

test("person evidence is only allowed on carried items or in a snapshot", () => {
  const tick = ev("person", { origin: "person", summary: "Ticked done by a person", text: undefined });
  const loose = makeRun([item("a", { status: "needs_human", note: "looks", evidence: [tick] })]);
  assert.ok(validateRun(loose, { dir: runDirWith(), files: false }).some((x) => x.includes("person evidence")));
  assert.deepEqual(validateRun(loose, { dir: runDirWith(), files: false, snapshot: true }), []);
  const carried = makeRun([item("a", { status: "needs_human", note: "looks", evidence: [tick], paths: ["a"], carried: { run: "f-1111111", branch: "f", commit: C1 } })], { since: "v1" });
  assert.deepEqual(validateRun(carried, { dir: runDirWith(), files: false }), []);
});
```

- [ ] **Step 2: Run** `node --test page/run.test.ts`. Expected: the two new tests FAIL.

- [ ] **Step 3: Implement in `run.ts`.** Messages, exactly: `item <id>: paths must be a list of git pathspecs (non-empty text)`; `item <id>: carried needs run, branch and the commit as a git sha`; `run: since must be the git ref the release run started from`; `run: retired entries need id, text and reason`; `item <id> evidence <n>: person evidence is only valid on a carried item`. `person` evidence needs neither text nor path (skip the "needs text or a path" rule for it). In `buildReport`/the page, nothing changes yet.

- [ ] **Step 4: Run** `node --test page/run.test.ts`. Expected: PASS, and the full suite passes.

- [ ] **Step 5: Commit** `git commit -am "Add paths, carried, since and retired to the run schema"` (with the Co-Authored-By trailer).

---

### Task 2: Git helpers

**Files:**
- Modify: `page/git.ts`
- Create: `page/git.test.ts`

**Interfaces:**
- Produces (all take the repo root, all tolerate failure as stated):
  - `repoId(root: string): string` — first of `git rev-list --max-parents=0 HEAD` sorted; throws if none.
  - `resolveRef(root: string, ref: string): string | null` — full sha via `rev-parse --verify <ref>^{commit}`.
  - `isAncestor(root: string, a: string, b: string): boolean`.
  - `commitExists(root: string, sha: string): boolean` — `cat-file -e <sha>^{commit}`.
  - `commitsInRange(root: string, from: string, to: string): string[]` — full shas of `git rev-list from..to`.
  - `commitDate(root: string, sha: string): string` — ISO committer date (`log -1 --format=%cI`).
  - `pathsChanged(root: string, from: string, to: string, paths: string[]): string[] | null` — the changed file names from `git diff --name-only from to -- <paths>`; `null` if `from` doesn't exist or git fails; `[]` means unchanged. Empty `paths` returns `null` (never carry).
  - `mergeMessages(root: string, from: string, to: string): { sha: string; subject: string }[]` — first-parent commits in range with their subject.
  - `originUrl(root: string): string | null`.

- [ ] **Step 1: Write the failing tests** in `git.test.ts`, building a temp repo (same `sh` helper style as `commands.test.ts`):
  - `repoId` is equal in the repo and in a `git worktree add` of it.
  - `pathsChanged`: commit A edits `src/a.ts`; commit B edits `src/b.ts`. `pathsChanged(root, A, B, ["src/a.ts"])` → `[]`; `(A, B, ["src/**"])` → `["src/b.ts"]`; `(A, B, [])` → `null`; `("0".repeat(40), B, ["src"])` → `null`.
  - Squash case: branch `feat` with two commits touching `src/a.ts`; squash-merge into `main` (`git merge --squash feat && git commit`). `pathsChanged(root, <feat tip>, <main HEAD>, ["src/a.ts"])` → `[]` (trees equal on that path), and `commitsInRange(root, <base>, "HEAD")` does not contain the feat tip.
  - `resolveRef(root, "nope")` → `null`; `isAncestor` true/false cases; `mergeMessages` returns the subject `Merged in feat (pull request #12)` for a merge commit made with that message.

- [ ] **Step 2: Run** `node --test page/git.test.ts`. Expected: FAIL (functions not exported).

- [ ] **Step 3: Implement** the functions in `git.ts` using its existing `git()` helper (export a `gitLines(cwd, ...args): string[] | null` if useful). Pass `paths` after `--`, as separate argv entries.

- [ ] **Step 4: Run** `node --test page/git.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `"Add the git helpers release runs need"`.

---

### Task 3: The history store

**Files:**
- Create: `page/history.ts`, `page/history.test.ts`

**Interfaces:**
- Consumes: `repoId` (Task 2); `Run`, `Evidence`, `runFolderName`, `validateRun` (`run.ts`); `PageState`, `parsePageState` (`checklist.ts`); `gitStateOrNone` (`git.ts`).
- Produces:
  ```ts
  export interface SavedRunInfo { name: string; branch: string; commit: string; created_at: string; title: string; release: boolean }
  export interface StartCheck { id: string; source_run: string; saved_id: string; text: string; steps?: string[]; paths?: string[]; carried: boolean }
  export interface ReleaseStart { since: string; head: string; checks: StartCheck[] }
  export interface HistoryStore {
    save(runDir: string): void;
    list(): SavedRunInfo[];                       // oldest first by created_at
    read(name: string): { run: Run; state: PageState; dir: string } | undefined;
    writeStart(runName: string, start: ReleaseStart): void;
    readStart(runName: string): ReleaseStart | undefined;
  }
  export function dataRoot(env?: NodeJS.ProcessEnv): string;
  export function storeFor(repoRoot: string, env?: NodeJS.ProcessEnv): HistoryStore;   // LocalHistoryStore at <dataRoot>/repos/<repoId>
  export class LocalHistoryStore implements HistoryStore { constructor(dir: string) }
  ```
- Layout under `repos/<id>/`: `runs/<run folder name>/{run.json,page-state.json,evidence/…}`, `starts/<release run folder name>.json`.

- [ ] **Step 1: Write the failing tests:**
  - `dataRoot({ VIBE_SANITY_DATA: "/x" })` → `/x`; `({ XDG_DATA_HOME: "/y" })` → `/y/vibe-sanity`; `({ HOME: "/h" })` → `/h/.local/share/vibe-sanity`.
  - `save` copies `run.json`, `page-state.json` and `evidence/*`, and not `report.md`, `checklist.md`, `page.html`; saving twice replaces the snapshot.
  - **Person tick at save:** page state `{ "0.1": { done: true } }` on item 2 (no status) → the snapshot's item 2 has evidence `{ kind: "person", origin: "person", summary: "Ticked done by a person", commit: run.commit, dirty: run.dirty }`. A `{ done: true, seeded: true }` entry adds nothing. The live run folder is not changed. The snapshot passes `validateRun(..., { snapshot: true })`.
  - **Prune:** branch `f` snapshot S1 has item `a` pass with `evidence/a.gif`; saving newer snapshot S2 of branch `f` where `a` also passes deletes S1's `evidence/a.gif` but keeps S1's `run.json`. A different branch's snapshot is untouched. If S2's `a` is `fail`, S1's file is kept.
  - `list()` marks a run with `since` as `release: true`; `read("missing")` → `undefined`; `writeStart`/`readStart` round-trip.

- [ ] **Step 2: Run** `node --test page/history.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `history.ts`. Use `cpSync` for evidence. Person ticks are matched to items by page-state key `"<section>.<item>"` at save time. Pruning runs inside `save`, only against older snapshots of the same branch, only for item ids whose newer result is `pass` or `covered`.

- [ ] **Step 4: Run** `node --test page/history.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `"Add the local history store"`.

---

### Task 4: Saving runs automatically, and `history` commands

**Files:**
- Modify: `page/commands.ts` (`cmdReport` ~383, `cmdServeRun` ~397), `page/cli.ts` (dispatch ~143, usage ~66 and header comment)
- Test: `page/commands.test.ts`

**Interfaces:**
- Consumes: `storeFor` (Task 3).
- Produces: `saveToHistory(dir: string): string | null` in `commands.ts` (returns the warning text on failure, else `null`); `cmdHistory(args: Args): number` handling `history save <run>` and `history list`.

- [ ] **Step 1: Write the failing tests** (CLI-level, with `VIBE_SANITY_DATA` set to a temp dir in `cli()`'s env):
  - After `report <run>`, `history list` prints a line containing the run folder name, its branch and short commit.
  - `history save <run>` exits 0 and the snapshot exists under `<data>/repos/*/runs/<name>/run.json`.
  - **Review Focus 3:** with `VIBE_SANITY_DATA` pointing at a read-only folder (`chmodSync(dir, 0o500)`), `report` exits 0, `report.md` exists, and stderr contains `not saved to history`.

- [ ] **Step 2: Run** `node --test page/commands.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement.** `cmdReport` and the `serve` save callback (when `finished`) call `saveToHistory`; a failure prints `Note: run not saved to history: <reason>` to stderr and never changes the exit code. Add `history` to `cli.ts` dispatch and usage: `history save <run>` / `history list`.

- [ ] **Step 4: Run** the full suite. Expected: PASS.

- [ ] **Step 5: Commit** `"Save runs to history on report and Done; add history commands"`.

---

### Task 5: PR hosts: GitHub and Bitbucket Cloud

**Files:**
- Create: `page/prhost.ts`, `page/prhost.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface MergedPr { number: number; title: string; branch: string; mergeCommit: string }  // mergeCommit may be short (Bitbucket)
  export interface PrHost { name: "GitHub" | "Bitbucket"; mergedPrs(sinceIso: string): Promise<MergedPr[]> }
  export type HostRef = { kind: "github" } | { kind: "bitbucket"; workspace: string; repo: string };
  export function detectHost(originUrl: string | null): HostRef | null;
  export interface BitbucketCreds { email: string; token: string }
  export function bitbucketCreds(env: NodeJS.ProcessEnv, keychain?: () => string | null): BitbucketCreds | { missing: string[] };
  export function hostFor(ref: HostRef, env: NodeJS.ProcessEnv): PrHost | { unavailable: string };
  export function matchPrs(prs: MergedPr[], rangeShas: string[]): { matched: (MergedPr & { sha: string })[]; unmatched: MergedPr[] };
  ```

- [ ] **Step 1: Write the failing tests:**
  - `detectHost`: `git@bitbucket.org:acme/app.git`, `https://user@bitbucket.org/acme/app.git` → `{ kind: "bitbucket", workspace: "acme", repo: "app" }`; `git@github.com:a/b.git` → `{ kind: "github" }`; `null` and other hosts → `null`.
  - `bitbucketCreds`: precedence `VIBE_SANITY_BITBUCKET_*` > `BITBUCKET_EMAIL`/`BITBUCKET_API_TOKEN` > `BB_EMAIL`/keychain; with nothing set and `keychain = () => null` → `{ missing: ["VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL", "VIBE_SANITY_BITBUCKET_TOKEN, BITBUCKET_API_TOKEN or the keychain item bitbucket-api-token"] }`.
  - **Bitbucket over HTTP:** a `node:http` server on 127.0.0.1 serving two pages (`next` link on page 1) for `/repositories/acme/app/pullrequests`; `hostFor` with `VIBE_SANITY_BITBUCKET_API=http://127.0.0.1:<port>` returns all PRs from both pages; the server asserts `state=MERGED`, a `q` containing `updated_on>=`, and `Authorization: Basic base64(email:token)`.
  - **Review Focus 5:** the server answers 401 → `mergedPrs` rejects with an error whose message is `Bitbucket: 401` and contains neither the email nor the token.
  - **GitHub:** `VIBE_SANITY_GH` pointing at a fake script that prints `[{"number":7,"title":"Lock","headRefName":"feat/lock","mergeCommit":{"oid":"<sha>"}}]` → one `MergedPr` with `branch: "feat/lock"`; the fake records its argv, which includes `--state merged` and `merged:>=`.
  - **Review Focus 1:** `matchPrs` with a short hash matching two range shas → that PR is in `unmatched`; a unique prefix → matched with the full `sha`.

- [ ] **Step 2: Run** `node --test page/prhost.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `prhost.ts`. Bitbucket: `GET <api>/repositories/<ws>/<repo>/pullrequests?state=MERGED&pagelen=50&q=<encodeURIComponent('updated_on>="<iso>"')>`, read `values[].{id,title,source.branch.name,merge_commit.hash}`, follow `next`. Default keychain reader: on `darwin` and without `VIBE_SANITY_NO_KEYCHAIN`, `spawnSync("security", ["find-generic-password", "-s", "bitbucket-api-token", "-w"])`. GitHub: `gh pr list --state merged --search "merged:>=<YYYY-MM-DD>" --json number,title,headRefName,mergeCommit --limit 1000`.

- [ ] **Step 4: Run** `node --test page/prhost.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `"Find merged PRs through GitHub or Bitbucket Cloud"`.

---

### Task 6: The carry-over rule and its enforcement

**Files:**
- Create: `page/carry.ts`, `page/carry.test.ts`

**Interfaces:**
- Consumes: `pathsChanged`, `commitExists` (Task 2); `HistoryStore`, `ReleaseStart` (Task 3); `Run`, `RunItem`, `Evidence` (Task 1).
- Produces:
  ```ts
  /** The newest result for a check across a branch's snapshots, oldest-first input. */
  export function newestResult(snapshots: { name: string; run: Run }[], id: string): { name: string; item: RunItem } | undefined;
  export type CarryDecision = { carry: true } | { carry: false; reason: string };
  /** Rules 1–5 of the spec for one saved item against the release HEAD. */
  export function carryDecision(item: RunItem, root: string, head: string): CarryDecision;
  /** Every carried-item problem in a release run, checked against the store. [] for a non-release run. */
  export function checkCarried(run: Run, runName: string, root: string, store: HistoryStore): string[];
  ```

- [ ] **Step 1: Write the failing tests** (temp repo; store in a temp `LocalHistoryStore`):
  - `carryDecision`: `pass` with evidence on commit A, paths unchanged A→HEAD → carry. Each of these → `carry: false` with a reason containing the quoted word: `fail` ("fail"), `needs_human` with no person evidence ("not passed"), no `paths` ("no paths"), any evidence `dirty: true` ("uncommitted"), evidence commit missing ("commit"), a change under paths ("changed: src/a.ts"). `covered` with `test` evidence and unchanged paths → carry. `needs_human` with `person` evidence → carry.
  - `newestResult`: id `a` passes in S1 and fails in S2 → returns S2's `fail`; an item with no status and no person evidence in S2 is skipped in favour of S1.
  - `checkCarried`, each producing a problem naming the item:
    - no start in the store → `item a: carried, but this release run's starting checks are not in the history store; run it again`.
    - a starting id missing from the run and not in `retired` → `check b from <source run> is missing: keep it or retire it with a reason`.
    - carried item whose source snapshot lacks it, or whose saved result isn't carryable → problem.
    - carried evidence whose `kind`/`commit`/`sha256` differ from the snapshot's → problem.
    - `text` or `steps` changed from the start → problem; `paths` narrowed (a saved pathspec removed) → problem; paths widened → no problem.
    - a file changed under the (widened) paths since the evidence commit → problem listing the files.
    - all good → `[]`.

- [ ] **Step 2: Run** `node --test page/carry.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `carry.ts`. Evidence commit for the rule = every evidence entry's `commit`; all must pass rules 2, 4 and 5. Compare evidence as a multiset of `(kind, commit, sha256 ?? summary)`.

- [ ] **Step 4: Run** `node --test page/carry.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `"Add the carry-over rule, checked against the store"`.

---

### Task 7: Building a release run with `init --since`

**Files:**
- Create: `page/release.ts`, `page/release.test.ts`
- Modify: `page/commands.ts` (`cmdInit` ~102; make it `async`), `page/cli.ts` (await `init`; usage line)

**Interfaces:**
- Consumes: Tasks 2, 3, 5, 6.
- Produces:
  ```ts
  export interface SourcePr { number?: number; title: string; branch: string; sha: string }
  export interface Sources { prs: SourcePr[]; runs: { pr: SourcePr; name: string; run: Run; dir: string }[]; unmatched: string[]; hostNote: string }
  export async function findSources(root: string, sinceSha: string, head: string, store: HistoryStore, env: NodeJS.ProcessEnv): Promise<Sources>;
  export function buildRelease(base: Run, runDir: string, since: string, sources: Sources, root: string): { run: Run; start: ReleaseStart };
  ```

- [ ] **Step 1: Write the failing tests:**
  - **findSources, GitHub (fake `gh`):** two PRs squash-merged into `main` after tag `v1`; saved PR runs for both branches → both found, one section per PR headed `PR #7: Lock` style. A snapshot of a reused branch name created before `v1`'s commit date is skipped. A release snapshot (`since` set) is never a source.
  - **findSources, no host:** a merge commit subject `Merged in feat/x (pull request #12)` or `Merge pull request #3 from acme/feat-y` or `Merge branch 'feat-z'` → matched by branch; a saved run whose `commit` is an ancestor of HEAD and not of `v1` → included; `hostNote` says `no PR host; matched from git history` and `unmatched` counts the squash commits it couldn't match.
  - **buildRelease:** a passing check with unchanged paths is copied with `status`, `note`, `carried`, and its evidence files copied to `evidence/carried/<source run>/<file>` with the same `sha256`; a check whose paths changed is copied with `text`, `steps`, `paths`, `surface`, `risk` and no status/evidence; `not_covered` lines are prefixed `PR #7: `; two runs using id `x` with different text → the second becomes `x-pr8` (or `x-<branch slug>` with no PR number); `start.checks` lists every copied check with `carried` set correctly.
  - **Review Focus 4:** a saved passing check whose snapshot evidence file is missing → copied to be run again; no throw.
  - **CLI:** `init --since v1` prints the run folder on stdout and, on stderr, each PR, the saved runs used, how many checks carried, and unmatched commits; `validate` on the result passes; the store has `starts/<name>.json`.
  - **Review Focus 2:** `init --since nope` → exit 1, stderr `--since nope is not a commit in this repo`, no new folder; `init --since <commit not an ancestor of HEAD>` → exit 1, stderr contains `is not an ancestor of HEAD`.

- [ ] **Step 2: Run** `node --test page/release.test.ts page/commands.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement** `release.ts` and wire `cmdInit`: without `--since` behaviour is byte-for-byte unchanged. With it: resolve and check the ref, `findSources`, `buildRelease`, write `run.json`, `store.writeStart(name, start)`, print the summary. Use `hostFor(detectHost(originUrl(root)), env)`; on a host error, fall back to git history and put `<host>: <message>; matched from git history` in `hostNote`.

- [ ] **Step 4: Run** the full suite. Expected: PASS.

- [ ] **Step 5: Commit** `"Start release runs from saved PR runs with init --since"`.

---

### Task 8: Enforce carry-over wherever a run is loaded

**Files:**
- Modify: `page/commands.ts` (`cmdValidate`, `cmdReport`, `cmdServeRun`, `cmdRenderRun`), `page/share.ts` (its `loadRun` call)
- Test: `page/commands.test.ts`

**Interfaces:**
- Consumes: `checkCarried` (Task 6), `storeFor` (Task 3), `loadRun`, `validateRun`.
- Produces: `loadRunChecked(dir: string): Run` in `commands.ts`: `loadRun`, then for a run with `since`, `checkCarried` against `storeFor(root)`; throws with every problem listed in the same format as `loadRun`.

- [ ] **Step 1: Write the failing tests** (CLI, building on Task 7's fixture):
  - Adding `carried` to a non-carried item in `run.json` → `validate` exits 1 and lists the problem; `report` and `serve` refuse the run.
  - Narrowing a carried item's `paths` → refused; widening → accepted.
  - Deleting a check present in the start without retiring it → refused; moving it to `retired` with a reason → accepted.
  - Removing `carried` and the status from a carried item (stricter) → accepted.
  - Pointing `VIBE_SANITY_DATA` at an empty folder → every carried item is refused.

- [ ] **Step 2: Run** `node --test page/commands.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `loadRunChecked` and use it in all four commands and in `share`. `cmdValidate` prints the carried problems with the others.

- [ ] **Step 4: Run** the full suite. Expected: PASS.

- [ ] **Step 5: Commit** `"Check carried items against the store in validate, serve, report and share"`.

---

### Task 9: Carried and retired checks in the report and on the page

**Files:**
- Modify: `page/run.ts` (`Bucket`, `buildReport`, `reportMarkdown`, `runToChecklist`), `page/checklist.ts` (`AgentResult`, badge rendering ~378, seeding ~684, `Checklist`), `page/page.css`
- Test: `page/run.test.ts`, `page/checklist.test.ts`

**Interfaces:**
- Produces: `Bucket` gains `"carried"`; `Report.counts.carried: number`; `AgentResult.carried?: string` (badge text) and `AgentResult.startDone?: boolean`; `Checklist.retired?: { text: string; reason: string }[]`.

- [ ] **Step 1: Write the failing tests:**
  - A carried `pass` lands in bucket `carried`; the report has `### Carried over (1)` after Passed, with the line containing `passed on \`1111111\` (PR #7)`; the summary reads `**0 failed · 0 need a person · 1 passed (1 carried over) · 0 skipped**`.
  - A carried `covered` lands in `needs_person` with `carried over from PR #7` in its line, and is not counted as passed.
  - A carried person tick with no page state, or seeded page state, lands in `passed` with `decidedBy` `person: checked on 1111111 (carried over from PR #7)` and counts in `person_checked`; an explicit untick (`{ done: false }`, not seeded) lands in `needs_person`.
  - `### Retired (1)` lists `- Old check: feature removed`; omitted when there are none.
  - Page: a carried item shows a `Carried over from PR #7` badge, and a carried pass or person tick starts ticked (`data-start-done` seeds `{ done: true, seeded: true }`); retired checks render as a collapsed `<details class="retired">` like Not covered.

- [ ] **Step 2: Run** `node --test page/run.test.ts page/checklist.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Badge text: `Carried over from PR #<n>` or `Carried over from <branch>` without a PR number. Reuse the `.not-covered` CSS for `.retired`.

- [ ] **Step 4: Run** the full suite. Expected: PASS. Then render a sample release run (`render <run>`) and look at it in a browser: carried badge, started ticks, Retired list.

- [ ] **Step 5: Commit** `"Show carried and retired checks in the report and on the page"`.

---

### Task 10: Instructions, docs and version

**Files:**
- Modify: `SKILL.md`, `roles/reviewer.md`, `plugins/vibe-sanity/.claude-plugin/plugin.json`, `README.md` (repo root), `docs/design.md`

- [ ] **Step 1: `roles/reviewer.md`:** in "Write the items", document `paths` (the files and folders whose change could break this check, erring wide; required for a result to ever carry over) and add it to the JSON example. Add a "Release run" section with exactly the reviewer powers in the spec's "The release reviewer": read `<ref>..HEAD`, add cross-PR checks with `paths`, un-carry with a one-line `note` reason, merge duplicates and retire (into `retired`, with `merged_into` for a merge), widen `paths`, rank all by risk, no cap, never add `carried`.
- [ ] **Step 2: `SKILL.md`:** a "Release runs" section: `$CLI init --since <ref> --title "<title>"`, then the normal flow; give the reviewer `<ref>..HEAD` and the release section of `reviewer.md`. Add `init --since`, `history save` and `history list` to Commands, and one line on Bitbucket credentials (the variable names from Global Constraints).
- [ ] **Step 3: `README.md`:** a short "Release runs" paragraph and the Bitbucket credential line; `docs/design.md`: mark open question 1 as answered by the check-history spec (local store, no repo changes).
- [ ] **Step 4: `plugin.json`:** version `1.1.0`. Run `claude plugin validate .` from the repo root. Expected: `Validation passed` (the two existing warnings may remain).
- [ ] **Step 5: Run** the full suite. Expected: PASS.
- [ ] **Step 6: Commit** `"Document release runs and bump the plugin to 1.1.0"`.
