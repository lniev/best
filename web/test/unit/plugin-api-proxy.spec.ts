import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { observeApiIngress } from "@/plugin-api-ingress";
import { proxy } from "@/proxy";

const web = "https://web.example.test";
const channel = "/api/auth/plugin-app/channel";
const id = crypto.randomUUID();
const step = { "x-best-app-step": crypto.randomUUID() };
const action = { ...step, "x-best-app-request": crypto.randomUUID() };
const root = "/api/agent/plugins/";
const resources = root + id + "/resources";
const read = root + "v2/" + id + "/read/";
const cookie = "best_refresh=" + "a".repeat(43);
const headers = {
  host: new URL(web).host,
  origin: web,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
  authorization: "Bearer example",
  cookie: "extra=private; " + cookie,
  referer: web + "/private",
};

// Exercise the Node first hop, including duplicate fields that cannot be
// represented by a NextRequest. Collapse aliases before calling Proxy.
async function fixture(t: TestContext) {
  const calls: { path: string; headers: IncomingHttpHeaders }[] = [];
  const api = createServer((req, res) => {
    calls.push({ path: req.url!, headers: req.headers });
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-request-id": id,
      "set-cookie": "unexpected=private",
    });
    res.end("{}");
  });
  const prior = { ...process.env };
  const ingress = createServer(async (req, res) => {
    req.resume();
    const path = req.url!.split("?")[0].replace(/\.rsc$/, "");
    const answer = await proxy(
      new NextRequest(web + path, {
        method: "POST",
        body: "{}",
        headers: req.headers as Record<string, string>,
      }),
    );
    if (answer.headers.has("x-middleware-rewrite")) res.statusCode = 599;
    else res.statusCode = answer.status;
    res.setHeader("x-request-id", answer.headers.get("x-request-id") ?? "");
    if (answer.headers.has("set-cookie")) res.statusCode = 598;
    res.end(await answer.text());
  });
  t.after(() => {
    for (const name of ["WEB_ORIGIN", "API_BASE_URL"]) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
    for (const s of [ingress, api]) {
      s.closeAllConnections();
      s.close();
    }
  });
  observeApiIngress();
  async function port(server: typeof api) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return address.port;
  }
  process.env.WEB_ORIGIN = web;
  process.env.API_BASE_URL = "http://127.0.0.1:" + (await port(api));
  const local = await port(ingress);
  async function send(path: string, extra: IncomingHttpHeaders = {}) {
    const r = request({
      hostname: "127.0.0.1",
      port: local,
      path,
      method: "POST",
      headers: { ...headers, ...extra },
    });
    r.end("{}");
    const [answer] = await once(r, "response");
    answer.resume();
    if (answer.statusCode === 200)
      assert.equal(answer.headers["x-request-id"], id);
    return answer.statusCode;
  }
  return { calls, send };
}

test("plugin proxy separates the login cookie, application headers and workspace posts", async (t) => {
  const { calls, send } = await fixture(t);
  for (const [path, extra] of [
    [channel, {}],
    [resources, step],
    [read + "app/input", action],
    [read + "bind", {}],
  ] as const) {
    assert.equal(await send(path, extra), 200);
    const call = calls.at(-1)!;
    assert.equal(call.path, path);
    assert.equal(call.headers.cookie, path === channel ? cookie : undefined);
    assert.equal(call.headers.referer, undefined);
    assert.equal(call.headers.authorization, headers.authorization);
    assert.equal(call.headers.origin, web);
    assert.equal(
      call.headers["x-best-app-step"],
      "x-best-app-step" in extra ? step["x-best-app-step"] : undefined,
    );
    assert.equal(
      call.headers["x-best-app-request"],
      extra === action ? action["x-best-app-request"] : undefined,
    );
  }
  assert.equal(calls.length, 4);
});

test("plugin proxy refuses collapsed paths and duplicate first-hop fields before forwarding", async (t) => {
  const { calls, send } = await fixture(t);
  for (const alias of [
    channel + "?",
    channel + "?_rsc=test",
    channel + ".rsc",
    channel.replace("/plugin", "/other/../plugin"),
  ])
    assert.equal(await send(alias), 403);
  for (const key of [
    "authorization",
    "content-type",
    "origin",
    "sec-fetch-site",
  ])
    assert.equal(
      await send(channel, {
        [key]: [headers[key as keyof typeof headers], "extra"],
      }),
      403,
    );
  assert.equal(await send(channel, { cookie: cookie + "; " + cookie }), 403);
  assert.equal(await send(channel, { host: "wrong.example.test" }), 421);
  assert.equal(
    await send(channel, { origin: "https://other.example.test" }),
    403,
  );
  assert.equal(await send(channel, { "sec-fetch-site": "same-site" }), 403);
  assert.equal(calls.length, 0);
});

test("private headers never use ordinary rewrites or the wrong endpoint", async (t) => {
  const { calls, send } = await fixture(t);
  for (const path of [
    "/api/auth/refresh",
    root + "catalog",
    read + "options",
    channel,
    resources,
    "/api/agent/mcp/approvals",
  ])
    assert.equal(await send(path, action), 403);
  for (const extra of [{}, step, { "x-best-app-request": crypto.randomUUID() }])
    assert.equal(await send(read + "app/input", extra), 403);
  assert.equal(await send(resources, { "x-best-app-step": "bad" }), 403);
  assert.equal(
    await send(read + "app/input", { ...action, "x-best-device-proof": "bad" }),
    403,
  );
  assert.equal(calls.length, 0);
});

test("a constructed request alone does not establish a trusted first hop", async (t) => {
  const { calls } = await fixture(t);
  const response = await proxy(
    new NextRequest(web + channel, { method: "POST", headers, body: "{}" }),
  );
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("V2 approval decision keeps the first-party authority required by the API guard", async (t) => {
  const { calls, send } = await fixture(t);
  const path = "/api/agent/mcp/v2/approvals/decision";
  assert.equal(await send(path, { "x-forwarded-host": "untrusted.test" }), 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.host, new URL(web).host);
  assert.equal(calls[0].headers.origin, web);
  assert.equal(calls[0].headers["x-forwarded-host"], undefined);
});
