/**
 * `share`: posts the report to the branch's pull request as one comment, and
 * updates that comment on every later share instead of adding another.
 *
 * It talks to GitHub only through the `gh` CLI (VIBE_SANITY_GH overrides the
 * binary, for tests), and never touches the working tree or the current
 * branch. Evidence files are uploaded only with --upload-evidence, only for
 * a PR from the same repo (a fork's PR gets text only), and from a public
 * repo only with --public as well. They go to an orphan branch,
 * `vibe-sanity-evidence`, through the git data API, so nothing is checked out.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type Args, loadRunChecked, repoOf, reportOpts, runDir } from "./commands.ts";
import { parsePageState } from "./checklist.ts";
import { gitStateOrNone } from "./git.ts";
import { allRunItems, buildReport, reportMarkdown } from "./run.ts";

export const MARKER = "<!-- vibe-sanity:report -->";
export const EVIDENCE_BRANCH = "vibe-sanity-evidence";

function gh(args: string[], input?: string): string {
  const bin = process.env.VIBE_SANITY_GH ?? "gh";
  const r = spawnSync(bin, args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`could not run ${bin}: ${r.error.message}. Install the GitHub CLI and run \`gh auth login\`.`);
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

const ghJson = <T>(args: string[], input?: string): T => JSON.parse(gh(args, input) || "null");

interface PrInfo {
  number: number;
  url: string;
  isCrossRepository: boolean;
}

interface Comment {
  id: number;
  body: string;
  user: { login: string };
}

/** Uploads files to the evidence branch; returns path → URL. */
function uploadEvidence(repo: string, folder: string, files: { path: string; full: string }[]): Record<string, string> {
  if (!files.length) return {};
  const parent = evidenceRef(repo)?.object?.sha;
  const tree = files.map((f) => {
    const blob = ghJson<{ sha: string }>(
      ["api", `repos/${repo}/git/blobs`, "--input", "-"],
      JSON.stringify({ content: readFileSync(f.full).toString("base64"), encoding: "base64" }),
    );
    return { path: `${folder}/${f.path}`, mode: "100644", type: "blob", sha: blob.sha };
  });
  const base = parent ? ghJson<{ tree: { sha: string } }>(["api", `repos/${repo}/git/commits/${parent}`]).tree.sha : undefined;
  const newTree = ghJson<{ sha: string }>(
    ["api", `repos/${repo}/git/trees`, "--input", "-"],
    JSON.stringify({ tree, ...(base ? { base_tree: base } : {}) }),
  );
  const commit = ghJson<{ sha: string }>(
    ["api", `repos/${repo}/git/commits`, "--input", "-"],
    JSON.stringify({ message: `vibe-sanity evidence for ${folder}`, tree: newTree.sha, parents: parent ? [parent] : [] }),
  );
  if (parent) {
    gh(["api", "-X", "PATCH", `repos/${repo}/git/refs/heads/${EVIDENCE_BRANCH}`, "--input", "-"], JSON.stringify({ sha: commit.sha }));
  } else {
    gh(["api", `repos/${repo}/git/refs`, "--input", "-"], JSON.stringify({ ref: `refs/heads/${EVIDENCE_BRANCH}`, sha: commit.sha }));
  }
  return Object.fromEntries(
    files.map((f) => [f.path, `https://github.com/${repo}/blob/${commit.sha}/${folder}/${f.path}?raw=true`]),
  );
}

/** The evidence branch's ref, or null when it doesn't exist yet. */
function evidenceRef(repo: string): { object: { sha: string } } | null {
  try {
    return ghJson(["api", `repos/${repo}/git/ref/heads/${EVIDENCE_BRANCH}`]);
  } catch {
    return null;
  }
}

export function cmdShare(args: Args): number {
  const dir = runDir(args.positional[0] ?? ".");
  const run = loadRunChecked(dir);
  const g = gitStateOrNone(dir);
  let state = {};
  try {
    state = parsePageState(JSON.parse(readFileSync(join(dir, "page-state.json"), "utf8"))) ?? {};
  } catch { /* no page state: nobody has ticked anything */ }
  const report = buildReport(run, state, g.commit, g.dirty, reportOpts(dir, run, repoOf(dir)));
  const dry = !!args.flags["dry-run"];

  const prArg = typeof args.flags.pr === "string" ? args.flags.pr : undefined;
  const pr = ghJson<PrInfo>(["pr", "view", ...(prArg ? [prArg] : []), "--json", "number,url,isCrossRepository"]);
  const repoInfo = ghJson<{ nameWithOwner: string; visibility: string }>(["repo", "view", "--json", "nameWithOwner,visibility"]);
  const repo = repoInfo.nameWithOwner;
  const isPublic = repoInfo.visibility.toUpperCase() === "PUBLIC";

  const files = allRunItems(run).flatMap((it) =>
    it.evidence.filter((e) => e.path && (e.kind === "recording" || e.kind === "screenshot")).map((e) => ({ path: e.path!, full: join(dir, e.path!) }))
  );
  let note = "";
  let links: Record<string, string> = {};
  if (args.flags["upload-evidence"]) {
    if (pr.isCrossRepository) note = "Evidence files were not uploaded: this PR comes from a fork, so the report is text only.";
    else if (isPublic && !args.flags.public) note = "Evidence files were not uploaded: the repo is public. Pass --public as well to upload them.";
    else if (dry) note = `(dry run: would upload ${files.length} evidence file${files.length === 1 ? "" : "s"} to ${EVIDENCE_BRANCH})`;
    else links = uploadEvidence(repo, dir.split("/").pop()!, files);
  } else if (files.length) {
    note = `${files.length} evidence file${files.length === 1 ? "" : "s"} (recordings, screenshots) stayed local.`;
  }

  const body = [MARKER, reportMarkdown(report, (p) => links[p]), note ? `\n<sub>${note}</sub>` : ""].join("\n");
  if (dry) {
    console.log(body);
    console.error(`(dry run: nothing posted to ${pr.url})`);
    return 0;
  }

  const me = gh(["api", "user", "--jq", ".login"]).trim();
  const comments = ghJson<Comment[][]>(["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr.number}/comments`]).flat();
  const mine = comments.filter((c) => c.user?.login === me && c.body?.includes(MARKER));
  const file = join(tmpdir(), `vibe-sanity-share-${process.pid}.json`);
  writeFileSync(file, JSON.stringify({ body }));
  if (mine.length) {
    gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${mine[0].id}`, "--input", file]);
    console.log(`Updated the report on ${pr.url}`);
  } else {
    gh(["api", `repos/${repo}/issues/${pr.number}/comments`, "--input", file]);
    console.log(`Posted the report on ${pr.url}`);
  }
  if (note) console.log(note);
  return 0;
}
