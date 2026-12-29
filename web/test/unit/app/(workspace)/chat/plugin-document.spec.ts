import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  embedDigest,
  loadPluginDocument,
} from "@/app/(workspace)/chat/plugin-document";

const url = "https://calendar.example.org/month";
const host = "https://web.example.net";
const html = "<h1>十二月</h1>";
const digest = createHash("sha256").update(html).digest("hex");
const load = (signal = new AbortController().signal) =>
  loadPluginDocument(url, digest, host, signal);

function response(
  body = html,
  headers: Record<string, string> = {},
  overrides: Partial<Response> = {},
) {
  const result = new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "frame-ancestors " + host,
      ...headers,
    },
  });
  for (const [key, value] of Object.entries({
    url,
    type: "cors",
    ...overrides,
  })) {
    Object.defineProperty(result, key, { value });
  }
  return result;
}

test("embed configuration pins a full canonical URL and a SHA-256 digest", () => {
  const config = JSON.stringify({ [url]: digest });
  assert.equal(embedDigest(url, config), digest);
  for (const other of [
    url + "/",
    url + "s",
    url + "?token",
    "https://calendar.example.org/",
  ]) {
    assert.equal(embedDigest(other, config), null);
  }
  for (const bad of [
    undefined,
    "{}",
    "[]",
    "{",
    "null",
    JSON.stringify({ [url]: "*" }),
  ]) {
    assert.equal(embedDigest(url, bad), null);
  }
  const local = "https://localhost/month";
  assert.equal(embedDigest(local, JSON.stringify({ [local]: digest })), null);
});

test("only an explicitly permitted reviewed response is used, with no credentials or redirect follow", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => response());
  const { signal } = new AbortController();
  assert.deepEqual(await load(signal), { html });
  assert.deepEqual(fetch.mock.calls[0].arguments, [
    url,
    {
      signal,
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "manual",
      cache: "no-store",
    },
  ]);
});

test("redirects, opaque responses, a changed body and oversized content fail closed", async (t) => {
  const queue = [
    response(html, {}, { type: "opaqueredirect" }),
    response(html, {}, { type: "opaque" }),
    response(html, {}, { redirected: true }),
    response(html, {}, { url: url + "s" }),
    response(html, {}, { url: "https://other.example.org/month" }),
    response("<script>unreviewed()</script>"),
    response("x".repeat(2 * 1024 * 1024 + 1)),
  ];
  t.mock.method(globalThis, "fetch", async () => queue.shift());
  while (queue.length) assert.equal(await load(), "blocked");
});

test("only a clear framing refusal is denied, missing consent is unsupported, unknown errors fail", async (t) => {
  let next: Response;
  t.mock.method(globalThis, "fetch", async () => next);
  for (const policy of ["frame-ancestors 'none'", "frame-ancestors 'self';"]) {
    next = response(html, { "content-security-policy": policy });
    assert.equal(await load(), "denied");
  }
  next = response(html, { "x-frame-options": "DENY" });
  assert.equal(await load(), "denied");
  for (const policy of [
    "",
    "frame-ancestors *",
    "frame-ancestors " + host + ".org",
    "frame-ancestors " + host + "; script-src 'none'",
  ]) {
    next = response(html, { "content-security-policy": policy });
    assert.equal(await load(), "unsupported");
  }
  next = response(html, { "content-type": "application/json" });
  assert.equal(await load(), "unsupported");
  next = response(html, {}, { status: 500 });
  assert.equal(await load(), "failed");
});
