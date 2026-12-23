// Asks the repo's PR host which PRs were merged since a date, and which PR is
// open for a branch. The Bitbucket token is only ever sent in an Authorization
// header from fetch.
import { spawnSync } from "node:child_process";
import { originUrl } from "./git.ts";

export interface MergedPr {
  number: number;
  title: string;
  branch: string;
  mergeCommit: string; // may be short (Bitbucket)
}
export interface PrHost {
  name: "GitHub" | "Bitbucket";
  mergedPrs(sinceIso: string): Promise<MergedPr[]>;
  /** The number of the open PR from this branch, or null when there is none. */
  openPr(branch: string): Promise<number | null>;
}
export type HostRef = { kind: "github" } | { kind: "bitbucket"; workspace: string; repo: string };
export interface BitbucketCreds {
  email: string;
  token: string;
}

export function detectHost(originUrl: string | null): HostRef | null {
  if (!originUrl) return null;
  const url = originUrl.trim();
  const bb = url.match(/^(?:[a-z+]+:\/\/(?:[^@/]+@)?bitbucket\.org\/|[^@/\s]+@bitbucket\.org:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (bb) return { kind: "bitbucket", workspace: bb[1], repo: bb[2] };
  if (/^(?:[a-z+]+:\/\/(?:[^@/]+@)?github\.com[/:]|[^@/\s]+@github\.com:)/i.test(url)) return { kind: "github" };
  return null;
}

function keychainToken(env: NodeJS.ProcessEnv): string | null {
  if (process.platform !== "darwin" || env.VIBE_SANITY_NO_KEYCHAIN) return null;
  const r = spawnSync("security", ["find-generic-password", "-s", "bitbucket-api-token", "-w"], { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim() || null;
}

export function bitbucketCreds(
  env: NodeJS.ProcessEnv,
  keychain: () => string | null = () => keychainToken(env),
): BitbucketCreds | { missing: string[] } {
  const email = env.VIBE_SANITY_BITBUCKET_EMAIL || env.BITBUCKET_EMAIL || env.BB_EMAIL;
  // Without an email the token is no use: don't open the keychain (it may prompt).
  const token = env.VIBE_SANITY_BITBUCKET_TOKEN || env.BITBUCKET_API_TOKEN || (email ? keychain() : null);
  const missing: string[] = [];
  if (!email) missing.push("VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL");
  if (!token) missing.push("VIBE_SANITY_BITBUCKET_TOKEN, BITBUCKET_API_TOKEN or the keychain item bitbucket-api-token");
  return email && token ? { email, token } : { missing };
}

/** How long one call to a PR host may take: $VIBE_SANITY_HOST_TIMEOUT_MS (for tests), else 30 s for Bitbucket and 60 s for gh. */
function hostTimeout(env: NodeJS.ProcessEnv, fallback: number): number {
  const ms = Number(env.VIBE_SANITY_HOST_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

const timedOut = (e: unknown) => (e as { name?: unknown })?.name === "TimeoutError";

interface BbPage {
  values?: {
    id: number;
    title: string;
    source?: { branch?: { name?: string } };
    merge_commit?: { hash?: string } | null;
  }[];
  next?: string;
}

function bitbucketHost(ref: { workspace: string; repo: string }, creds: BitbucketCreds, env: NodeJS.ProcessEnv): PrHost {
  const api = (env.VIBE_SANITY_BITBUCKET_API || "https://api.bitbucket.org/2.0").replace(/\/+$/, "");
  const auth = `Basic ${Buffer.from(`${creds.email}:${creds.token}`).toString("base64")}`;
  const timeout = hostTimeout(env, 30_000);
  const repoApi = `${api}/repositories/${encodeURIComponent(ref.workspace)}/${encodeURIComponent(ref.repo)}`;
  return {
    name: "Bitbucket",
    async openPr(branch) {
      // BBQL string: a quote or backslash in the branch name is escaped.
      const q = encodeURIComponent(`source.branch.name="${branch.replace(/["\\]/g, "\\$&")}"`);
      const res = await fetch(`${repoApi}/pullrequests?state=OPEN&pagelen=1&q=${q}`, {
        headers: { Authorization: auth, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(hostTimeout(env, OPEN_PR_TIMEOUT)),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Bitbucket: ${res.status}`);
      }
      const body = (await res.json()) as { values?: { id?: unknown }[] };
      const id = body.values?.[0]?.id;
      return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
    },
    async mergedPrs(sinceIso) {
      const q = encodeURIComponent(`updated_on>="${sinceIso}"`);
      let next: string | undefined =
        `${api}/repositories/${encodeURIComponent(ref.workspace)}/${encodeURIComponent(ref.repo)}/pullrequests?state=MERGED&pagelen=50&q=${q}`;
      const out: MergedPr[] = [];
      for (let pages = 0; next && pages < 200; pages++) {
        let res: Response;
        // One timer per page, for the request and its body.
        const signal = AbortSignal.timeout(timeout);
        try {
          res = await fetch(next, { headers: { Authorization: auth, Accept: "application/json" }, redirect: "error", signal });
        } catch (e) {
          if (timedOut(e)) throw new Error("Bitbucket: timed out");
          const code = (e as { cause?: { code?: unknown } }).cause?.code ?? (e as { code?: unknown }).code;
          throw new Error(`Bitbucket: ${typeof code === "string" ? code : "request failed"}`);
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`Bitbucket: ${res.status}`);
        }
        let body: BbPage;
        try {
          body = (await res.json()) as BbPage;
        } catch (e) {
          if (timedOut(e) || signal.aborted) throw new Error("Bitbucket: timed out");
          throw new Error("Bitbucket: bad response");
        }
        for (const v of body.values ?? []) {
          const hash = v.merge_commit?.hash;
          if (!hash) continue;
          out.push({ number: v.id, title: v.title, branch: v.source?.branch?.name ?? "", mergeCommit: hash });
        }
        if (body.next) {
          let resolved: URL;
          try {
            resolved = new URL(body.next, `${api}/`);
          } catch {
            throw new Error("Bitbucket: bad response");
          }
          if (resolved.origin !== new URL(api).origin) throw new Error("Bitbucket: bad response");
          next = resolved.href;
        } else next = undefined;
      }
      return out;
    },
  };
}

function githubHost(env: NodeJS.ProcessEnv, root: string): PrHost {
  return {
    name: "GitHub",
    async openPr(branch) {
      // Open PRs only: a branch name reused after a merge must not name the old PR.
      const r = spawnSync(env.VIBE_SANITY_GH ?? "gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number", "--limit", "1"], {
        cwd: root,
        encoding: "utf8",
        timeout: hostTimeout(env, OPEN_PR_TIMEOUT),
      });
      if (r.error || r.status !== 0) throw new Error("GitHub: gh failed");
      const n = (JSON.parse(r.stdout || "[]") as { number?: unknown }[])[0]?.number;
      return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
    },
    async mergedPrs(sinceIso) {
      const args = [
        "pr", "list", "--state", "merged",
        "--search", `merged:>=${sinceIso.slice(0, 10)}`,
        "--json", "number,title,headRefName,mergeCommit",
        "--limit", "1000",
      ];
      // In the repo root, so gh finds this repo whatever folder init ran from.
      const r = spawnSync(env.VIBE_SANITY_GH ?? "gh", args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: hostTimeout(env, 60_000),
      });
      if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new Error("GitHub: timed out");
      if (r.error) throw new Error("GitHub: gh not available");
      if (r.status !== 0) throw new Error("GitHub: gh failed");
      let rows: { number: number; title: string; headRefName: string; mergeCommit?: { oid?: string } | null }[];
      try {
        rows = JSON.parse(r.stdout || "[]");
      } catch {
        throw new Error("GitHub: bad response");
      }
      return rows
        .filter((p) => p.mergeCommit?.oid)
        .map((p) => ({ number: p.number, title: p.title, branch: p.headRefName, mergeCommit: p.mergeCommit!.oid! }));
    },
  };
}

/** The host for a repo; `root` is the repo's top folder, where gh runs. */
export function hostFor(ref: HostRef, env: NodeJS.ProcessEnv, root: string): PrHost | { unavailable: string } {
  if (ref.kind === "github") return githubHost(env, root);
  const creds = bitbucketCreds(env);
  if ("missing" in creds) return { unavailable: `Bitbucket: no credentials (looked for ${creds.missing.join("; ")})` };
  return bitbucketHost(ref, creds, env);
}

/** How long the page waits for its PR lookup: it runs before the page is served. */
const OPEN_PR_TIMEOUT = 5000;

/**
 * The open PR for a branch, on GitHub (through gh) or Bitbucket Cloud (with
 * its credentials). An origin that is neither is tried with gh, which knows
 * GitHub Enterprise hosts. Null when there is no PR, the host can't be asked,
 * or it doesn't answer in time: the page then names the branch.
 */
export async function openPrNumber(root: string, branch: string, env: NodeJS.ProcessEnv = process.env): Promise<number | null> {
  if (!branch || branch === "detached" || branch === "none") return null;
  const host = hostFor(detectHost(originUrl(root)) ?? { kind: "github" }, env, root);
  if ("unavailable" in host) return null;
  try {
    return await host.openPr(branch);
  } catch {
    return null;
  }
}

export function matchPrs(
  prs: MergedPr[],
  rangeShas: string[],
): { matched: (MergedPr & { sha: string })[]; unmatched: MergedPr[] } {
  const matched: (MergedPr & { sha: string })[] = [];
  const unmatched: MergedPr[] = [];
  for (const pr of prs) {
    const h = pr.mergeCommit.toLowerCase();
    const hits = h ? rangeShas.filter((s) => s.toLowerCase().startsWith(h)) : [];
    if (hits.length === 1) matched.push({ ...pr, sha: hits[0] });
    else unmatched.push(pr);
  }
  return { matched, unmatched };
}
