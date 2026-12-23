import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { bitbucketCreds, detectHost, hostFor, matchPrs, openPrNumber } from "./prhost.ts";

test("detectHost reads Bitbucket, GitHub and others", () => {
  const bb = { kind: "bitbucket", workspace: "acme", repo: "app" };
  assert.deepEqual(detectHost("git@bitbucket.org:acme/app.git"), bb);
  assert.deepEqual(detectHost("https://user@bitbucket.org/acme/app.git"), bb);
  assert.deepEqual(detectHost("git@github.com:a/b.git"), { kind: "github" });
  assert.equal(detectHost(null), null);
  assert.equal(detectHost("git@gitlab.com:a/b.git"), null);
});

test("bitbucketCreds precedence and missing list", () => {
  const none = () => null;
  assert.deepEqual(
    bitbucketCreds(
      { VIBE_SANITY_BITBUCKET_EMAIL: "a@x", VIBE_SANITY_BITBUCKET_TOKEN: "t1", BITBUCKET_EMAIL: "b@x", BITBUCKET_API_TOKEN: "t2" },
      none,
    ),
    { email: "a@x", token: "t1" },
  );
  assert.deepEqual(bitbucketCreds({ BITBUCKET_EMAIL: "b@x", BITBUCKET_API_TOKEN: "t2", BB_EMAIL: "c@x" }, none), {
    email: "b@x",
    token: "t2",
  });
  assert.deepEqual(bitbucketCreds({ BB_EMAIL: "c@x" }, () => "kc"), { email: "c@x", token: "kc" });
  assert.deepEqual(bitbucketCreds({}, none), {
    missing: [
      "VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL",
      "VIBE_SANITY_BITBUCKET_TOKEN, BITBUCKET_API_TOKEN or the keychain item bitbucket-api-token",
    ],
  });
});

test("hostFor reports missing Bitbucket credentials", () => {
  const h = hostFor({ kind: "bitbucket", workspace: "acme", repo: "app" }, { VIBE_SANITY_NO_KEYCHAIN: "1" }, tmpdir());
  assert.deepEqual(h, {
    unavailable:
      "Bitbucket: no credentials (looked for VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL; VIBE_SANITY_BITBUCKET_TOKEN, BITBUCKET_API_TOKEN or the keychain item bitbucket-api-token)",
  });
});

async function withServer(handler: (req: IncomingMessage, res: ServerResponse, base: string) => void, run: (base: string) => Promise<void>) {
  let base = "";
  const server = createServer((req, res) => handler(req, res, base));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const bbRef = { kind: "bitbucket", workspace: "acme", repo: "app" } as const;

test("Bitbucket follows pages and sends the right query and auth", async () => {
  const seen: { url: URL; auth: string | undefined }[] = [];
  await withServer(
    (req, res, base) => {
      const url = new URL(req.url ?? "", base);
      seen.push({ url, auth: req.headers.authorization });
      assert.equal(url.pathname, "/repositories/acme/app/pullrequests");
      const page2 = url.searchParams.get("page") === "2";
      const body = page2
        ? { values: [{ id: 2, title: "B", source: { branch: { name: "b" } }, merge_commit: { hash: "bbbbbbbbbbbb" } }] }
        : {
            values: [{ id: 1, title: "A", source: { branch: { name: "a" } }, merge_commit: { hash: "aaaaaaaaaaaa" } }],
            next: `${base}/repositories/acme/app/pullrequests?page=2&state=MERGED`,
          };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    },
    async (base) => {
      const h = hostFor(bbRef, {
        VIBE_SANITY_BITBUCKET_API: base,
        VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
        VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
      }, tmpdir());
      assert.ok("mergedPrs" in h);
      const prs = await h.mergedPrs("2026-12-01T10:00:00.000Z");
      assert.deepEqual(prs, [
        { number: 1, title: "A", branch: "a", mergeCommit: "aaaaaaaaaaaa" },
        { number: 2, title: "B", branch: "b", mergeCommit: "bbbbbbbbbbbb" },
      ]);
      assert.equal(seen.length, 2);
      const first = seen[0].url.searchParams;
      assert.equal(first.get("state"), "MERGED");
      assert.ok(first.get("q")?.includes("updated_on>="));
      for (const s of seen) assert.equal(s.auth, `Basic ${Buffer.from("me@x.io:sekret").toString("base64")}`);
    },
  );
});

test("Bitbucket refuses a next link to another origin", async () => {
  let other = 0;
  await withServer(
    (_req, res) => {
      other++;
      res.end("{}");
    },
    async (otherBase) => {
      await withServer(
        (_req, res) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ values: [], next: `${otherBase}/steal` }));
        },
        async (base) => {
          const h = hostFor(bbRef, {
            VIBE_SANITY_BITBUCKET_API: base,
            VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
            VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
          }, tmpdir());
          assert.ok("mergedPrs" in h);
          await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), { message: "Bitbucket: bad response" });
        },
      );
    },
  );
  assert.equal(other, 0);
});

test("Bitbucket 401 error leaks no credentials", async () => {
  await withServer(
    (_req, res) => {
      res.statusCode = 401;
      res.end("nope");
    },
    async (base) => {
      const h = hostFor(bbRef, {
        VIBE_SANITY_BITBUCKET_API: base,
        VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
        VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
      }, tmpdir());
      assert.ok("mergedPrs" in h);
      await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), (e: Error) => {
        assert.equal(e.message, "Bitbucket: 401");
        assert.ok(!e.message.includes("sekret") && !e.message.includes("me@x.io"));
        return true;
      });
    },
  );
});

test("Bitbucket network failure gives a code, no credentials", async () => {
  const h = hostFor(bbRef, {
    VIBE_SANITY_BITBUCKET_API: "http://127.0.0.1:1",
    VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
    VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
  }, tmpdir());
  assert.ok("mergedPrs" in h);
  await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), (e: Error) => {
    assert.match(e.message, /^Bitbucket: \S/);
    assert.ok(!e.message.includes("sekret") && !e.message.includes("me@x.io"));
    return true;
  });
});

function fakeGh(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "vs-gh-"));
  const bin = join(dir, "gh");
  writeFileSync(bin, script.replaceAll("$ARGV", join(dir, "argv")));
  chmodSync(bin, 0o755);
  return { bin, argv: () => readFileSync(join(dir, "argv"), "utf8").split("\n").filter(Boolean) };
}

test("GitHub lists merged PRs through gh", async () => {
  const sha = "a".repeat(40);
  const gh = fakeGh(
    `#!/bin/sh\nfor a in "$@"; do echo "$a" >> "$ARGV"; done\necho '[{"number":7,"title":"Lock","headRefName":"feat/lock","mergeCommit":{"oid":"${sha}"}}]'\n`,
  );
  const h = hostFor({ kind: "github" }, { VIBE_SANITY_GH: gh.bin }, tmpdir());
  assert.ok("mergedPrs" in h);
  const prs = await h.mergedPrs("2026-12-01T10:00:00.000Z");
  assert.deepEqual(prs, [{ number: 7, title: "Lock", branch: "feat/lock", mergeCommit: sha }]);
  const argv = gh.argv();
  assert.ok(argv.includes("--state") && argv[argv.indexOf("--state") + 1] === "merged");
  assert.ok(argv.includes("merged:>=2026-12-01"));
});

test("GitHub without gh rejects with a plain message", async () => {
  const h = hostFor({ kind: "github" }, { VIBE_SANITY_GH: "/nonexistent/gh" }, tmpdir());
  assert.ok("mergedPrs" in h);
  await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), { message: "GitHub: gh not available" });
});

test("matchPrs needs exactly one prefix match", () => {
  const s1 = "abc1234" + "0".repeat(33);
  const s2 = "abc1234" + "1".repeat(33);
  const s3 = "fff9999" + "0".repeat(33);
  const prs = [
    { number: 1, title: "dup", branch: "a", mergeCommit: "abc1234" },
    { number: 2, title: "uniq", branch: "b", mergeCommit: "FFF9999" },
    { number: 3, title: "none", branch: "c", mergeCommit: "deadbee" },
  ];
  const r = matchPrs(prs, [s1, s2, s3]);
  assert.deepEqual(r.matched, [{ ...prs[1], sha: s3 }]);
  assert.deepEqual(r.unmatched.map((p) => p.number), [1, 3]);
});

// ---- final review fixes ----

test("bitbucketCreds does not read the keychain when the email is missing", () => {
  let asked = 0;
  const keychain = () => {
    asked++;
    return "kc";
  };
  assert.deepEqual(bitbucketCreds({}, keychain), {
    missing: [
      "VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL",
      "VIBE_SANITY_BITBUCKET_TOKEN, BITBUCKET_API_TOKEN or the keychain item bitbucket-api-token",
    ],
  });
  assert.deepEqual(bitbucketCreds({ BITBUCKET_API_TOKEN: "t" }, keychain), { missing: ["VIBE_SANITY_BITBUCKET_EMAIL, BITBUCKET_EMAIL or BB_EMAIL"] });
  assert.equal(asked, 0);
  assert.deepEqual(bitbucketCreds({ BB_EMAIL: "c@x" }, keychain), { email: "c@x", token: "kc" });
  assert.equal(asked, 1);
});

test("a Bitbucket server that never answers times out, with no credentials in the error", { timeout: 5_000 }, async () => {
  await withServer(
    () => {
      // Never answers.
    },
    async (base) => {
      const h = hostFor(bbRef, {
        VIBE_SANITY_BITBUCKET_API: base,
        VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
        VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
        VIBE_SANITY_HOST_TIMEOUT_MS: "200",
      }, tmpdir());
      assert.ok("mergedPrs" in h);
      await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), { message: "Bitbucket: timed out" });
    },
  );
});

test("a Bitbucket body that stalls times out too", { timeout: 5_000 }, async () => {
  await withServer(
    (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.write('{"values": [');
    },
    async (base) => {
      const h = hostFor(bbRef, {
        VIBE_SANITY_BITBUCKET_API: base,
        VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io",
        VIBE_SANITY_BITBUCKET_TOKEN: "sekret",
        VIBE_SANITY_HOST_TIMEOUT_MS: "200",
      }, tmpdir());
      assert.ok("mergedPrs" in h);
      await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), { message: "Bitbucket: timed out" });
    },
  );
});

test("a gh that hangs times out", { timeout: 5_000 }, async () => {
  const gh = fakeGh("#!/bin/sh\nexec sleep 5\n");
  const h = hostFor({ kind: "github" }, { VIBE_SANITY_GH: gh.bin, VIBE_SANITY_HOST_TIMEOUT_MS: "200" }, tmpdir());
  assert.ok("mergedPrs" in h);
  const started = Date.now();
  await assert.rejects(h.mergedPrs("2026-12-01T00:00:00Z"), { message: "GitHub: timed out" });
  assert.ok(Date.now() - started < 10_000);
});

test("gh runs in the repo root, not the current folder", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vs-root-")));
  const gh = fakeGh('#!/bin/sh\npwd > "$ARGV"\necho "[]"\n');
  const h = hostFor({ kind: "github" }, { VIBE_SANITY_GH: gh.bin }, root);
  assert.ok("mergedPrs" in h);
  await h.mergedPrs("2026-12-01T00:00:00Z");
  assert.deepEqual(gh.argv(), [root]);
});

const bbEnv = (base: string) => ({ VIBE_SANITY_BITBUCKET_API: base, VIBE_SANITY_BITBUCKET_EMAIL: "me@x.io", VIBE_SANITY_BITBUCKET_TOKEN: "sekret" });

test("Bitbucket finds the open PR for a branch, with the branch name quoted safely", async () => {
  const seen: URL[] = [];
  await withServer(
    (req, res, base) => {
      const url = new URL(req.url ?? "", base);
      seen.push(url);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ values: url.searchParams.get("q")?.includes("feat/lock") ? [{ id: 42 }] : [] }));
    },
    async (base) => {
      const h = hostFor(bbRef, bbEnv(base), tmpdir());
      assert.ok("openPr" in h);
      assert.equal(await h.openPr("feat/lock"), 42);
      assert.equal(await h.openPr('odd"name\\x'), null);
      assert.equal(seen[0].pathname, "/repositories/acme/app/pullrequests");
      assert.equal(seen[0].searchParams.get("state"), "OPEN");
      assert.equal(seen[0].searchParams.get("q"), 'source.branch.name="feat/lock"');
      assert.equal(seen[1].searchParams.get("q"), 'source.branch.name="odd\\"name\\\\x"');
    },
  );
});

function repoWithOrigin(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vs-pr-"));
  for (const args of [["init", "-q"], ["remote", "add", "origin", url]]) spawnSync("git", args, { cwd: dir });
  return dir;
}

test("openPrNumber asks Bitbucket for a Bitbucket origin, and gives null without credentials or on errors", async () => {
  const dir = repoWithOrigin("git@bitbucket.org:acme/app.git");
  await withServer(
    (req, res) => {
      if (req.url?.includes("broken")) { res.statusCode = 500; res.end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ values: [{ id: 9 }] }));
    },
    async (base) => {
      assert.equal(await openPrNumber(dir, "feat/lock", bbEnv(base)), 9);
      assert.equal(await openPrNumber(dir, "broken", bbEnv(base)), null);
      assert.equal(await openPrNumber(dir, "detached", bbEnv(base)), null);
    },
  );
  assert.equal(await openPrNumber(dir, "feat/lock", { VIBE_SANITY_NO_KEYCHAIN: "1" }), null);
});

test("openPrNumber asks gh for open PRs only on GitHub and other origins", async () => {
  const gh = fakeGh(`#!/bin/sh\nfor a in "$@"; do echo "$a" >> "$ARGV"; done\necho '[{"number":7}]'\n`);
  assert.equal(await openPrNumber(repoWithOrigin("git@github.com:o/r.git"), "feat/lock", { VIBE_SANITY_GH: gh.bin }), 7);
  const argv = gh.argv();
  assert.deepEqual(argv.slice(0, 7), ["pr", "list", "--head", "feat/lock", "--state", "open", "--json"]);
  // GitHub Enterprise and other hosts: gh may know them.
  assert.equal(await openPrNumber(repoWithOrigin("git@ghe.example.com:o/r.git"), "b", { VIBE_SANITY_GH: gh.bin }), 7);
  const none = fakeGh(`#!/bin/sh\necho '[]'\n`);
  assert.equal(await openPrNumber(repoWithOrigin("git@github.com:o/r.git"), "b", { VIBE_SANITY_GH: none.bin }), null);
  assert.equal(await openPrNumber(repoWithOrigin("git@github.com:o/r.git"), "b", { VIBE_SANITY_GH: "/nonexistent/gh" }), null);
});
