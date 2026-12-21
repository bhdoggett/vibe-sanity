import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, REDACTED } from "./redact.ts";

const cases: [string, string, string][] = [
  ["auth header", "> Authorization: Bearer abc.def.ghi", "> Authorization: [redacted]"],
  ["cookie header", "Cookie: session=abc123; other=1", "Cookie: [redacted]"],
  ["set-cookie", "< Set-Cookie: sid=xyz; HttpOnly", "< Set-Cookie: [redacted]"],
  ["curl -H", `curl -H 'Authorization: Bearer s3cr3tvalue' http://x`, `curl -H 'Authorization: [redacted]' http://x`],
  ["bearer inline", "token was Bearer abcdefghijklmnop", "token was Bearer [redacted]"],
  ["github", "GH=ghp_" + "a".repeat(36), "GH=[redacted]"],
  ["anthropic", "key sk-ant-" + "b".repeat(40), "key [redacted]"],
  ["stripe", "sk_live_" + "c".repeat(24), "[redacted]"],
  ["aws", "AKIA" + "D".repeat(16), "[redacted]"],
  ["slack", "xoxb-1234567890-abcdef", "[redacted]"],
  ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2hlcmU", "[redacted]"],
  ["url creds", "postgres://admin:hunter2@db:5432/app", "postgres://admin:[redacted]@db:5432/app"],
  ["json password", `{"email":"a@b.c","password":"hunter2"}`, `{"email":"a@b.c","password":"[redacted]"}`],
  ["query secret", "GET /cb?code=1&client_secret=abc123", "GET /cb?code=1&client_secret=[redacted]"],
  ["env line", "API_KEY=abc123\nOTHER=1", "API_KEY=[redacted]\nOTHER=1"],
];

for (const [name, input, expected] of cases) {
  test(`redact: ${name}`, () => assert.equal(redact(input), expected));
}

test("redact: private key blocks", () => {
  const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----";
  assert.ok(!redact(`x\n${key}\ny`).includes("MIIEow"));
  assert.ok(redact(key).includes(REDACTED));
});

test("redact: ordinary output is left alone", () => {
  const text = "POST /document/lock {\"id\":\"e2e_1\",\"locked\":false}\n200 {\"locked\":false}\nok 12 tests passed";
  assert.equal(redact(text), text);
});
