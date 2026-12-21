import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestAllowed } from "./guard.ts";

const PORT = 4321;

test("requestAllowed: GET from the page's own host is allowed, with or without Origin", () => {
  assert.equal(requestAllowed({ method: "GET", host: "127.0.0.1:4321", port: PORT }), true);
  assert.equal(requestAllowed({ method: "GET", host: "localhost:4321", port: PORT }), true);
  assert.equal(
    requestAllowed({ method: "GET", host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321", port: PORT }),
    true,
  );
});

test("requestAllowed: any other Host is refused, so DNS rebinding fails", () => {
  for (const host of [undefined, "", "evil.example:4321", "127.0.0.1", "127.0.0.1:80", "localhost:1234", "127.0.0.2:4321"]) {
    assert.equal(requestAllowed({ method: "GET", host, port: PORT }), false, `host ${host}`);
  }
});

test("requestAllowed: anything but GET needs an Origin equal to the Host", () => {
  for (const method of ["POST", "PUT"]) {
    assert.equal(
      requestAllowed({ method, host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321", port: PORT }),
      true,
    );
    assert.equal(
      requestAllowed({ method, host: "localhost:4321", origin: "http://localhost:4321", port: PORT }),
      true,
    );
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      "http://evil.example:4321",
      "http://localhost:4321", // a different origin from the Host 127.0.0.1:4321
      "https://127.0.0.1:4321",
      "http://127.0.0.1:4322",
    ]) {
      assert.equal(
        requestAllowed({ method, host: "127.0.0.1:4321", origin, port: PORT }),
        false,
        `${method} origin ${origin}`,
      );
    }
  }
});

test("requestAllowed: a GET with a foreign Origin is refused", () => {
  assert.equal(
    requestAllowed({ method: "GET", host: "127.0.0.1:4321", origin: "https://evil.example", port: PORT }),
    false,
  );
});

/** One raw request, so Host and Origin can be anything. */
function send(port: number, method: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end(method === "PUT" ? "{}" : undefined);
  });
}

test("serve refuses cross-site and rebound requests, and still serves its own page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vibe-sanity-guard-"));
  const checklist = join(dir, "list.md");
  await writeFile(checklist, "# Guard\n\n## One\n- a test\n");
  const cli = new URL("./cli.ts", import.meta.url).pathname;
  const child = spawn(process.execPath, [cli, "serve", checklist, "--no-open"], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const port = await new Promise<number>((done, fail) => {
      let out = "";
      child.stdout.on("data", (d) => {
        out += d;
        const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) done(Number(m[1]));
      });
      child.on("exit", (code) => fail(new Error(`serve exited ${code}`)));
    });
    const own = `127.0.0.1:${port}`;
    const same = { host: own, origin: `http://${own}` };

    assert.equal(await send(port, "GET", "/", { host: own }), 200);
    assert.equal(await send(port, "GET", "/", { host: `localhost:${port}` }), 200);
    assert.equal(await send(port, "GET", "/state", { host: `evil.example:${port}` }), 403);
    assert.equal(await send(port, "PUT", "/state", { host: own, origin: "https://evil.example" }), 403);
    assert.equal(await send(port, "PUT", "/state", { host: own }), 403);
    assert.equal(await send(port, "POST", "/media/0/x.gif", { host: own, origin: "https://evil.example" }), 403);
    assert.equal(await send(port, "POST", "/finish", { host: own, origin: "https://evil.example" }), 403);
    assert.equal(await send(port, "POST", "/finish", { host: own }), 403);
    assert.equal(child.exitCode, null, "a refused /finish must not end the server");

    assert.equal(await send(port, "PUT", "/state", { ...same, "content-type": "application/json" }), 204);
    const exited = new Promise((done) => child.on("exit", done));
    assert.equal(await send(port, "POST", "/finish", same), 204);
    await exited;
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
