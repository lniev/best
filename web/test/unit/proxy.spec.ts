import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

const web = "https://web.example.test";
const api = "https://api.example.test";
const root = "/api/agent/mcp/";

test("only the canonical host lease strips referrer and cookies without weakening CSRF", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ["WEB_ORIGIN", "API_BASE_URL"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.WEB_ORIGIN = web;
  process.env.API_BASE_URL = api;
  const prefix = "/api/agent/plugins/";
  const id = crypto.randomUUID();
  const path = prefix + id + "/task-lease";
  const headers = {
    authorization: "Bearer synthetic",
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
    cookie: "unrelated=private",
    referer: web + "/chat/private?view=private",
  };
  const sent = request(path, "POST", headers).headers;
  assert.equal(sent.get("x-middleware-rewrite"), api + path);
  assert.equal(sent.get("x-middleware-request-origin"), web);
  assert.equal(
    sent.get("x-middleware-request-authorization"),
    headers.authorization,
  );
  assert.equal(sent.has("x-middleware-request-referer"), false);
  assert.equal(sent.has("x-middleware-request-cookie"), false);
  for (const changed of [
    { origin: api },
    { origin: "null" },
    { "sec-fetch-site": "same-site" },
    { "content-type": "text/plain" },
    { "content-encoding": "gzip" },
    { authorization: "" },
    { "x-best-device-proof": "bad" },
  ]) {
    assert.equal(request(path, "POST", { ...headers, ...changed }).status, 403);
  }
  for (const alias of [
    path + "?x=1",
    path + "/",
    path + "/extra",
    path.replace(id, "bad"),
    path.replace("task-lease", "%74ask-lease"),
    path.toUpperCase().replace("/API", "/api"),
    prefix + "v2/" + id + "/task-lease",
  ]) {
    const rejected = request(alias, "POST", headers);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("cache-control"), "no-store");
    assert.equal(rejected.headers.has("x-middleware-rewrite"), false);
  }
  assert.equal(request(path, "GET", headers).status, 403);
  for (const p of [
    "catalog",
    "v2/catalog",
    "packages",
    "v2/packages",
    id + "/upgrade",
    "v2/" + id + "/upgrade",
    id + "/resources",
  ]) {
    const ordinary = request(
      prefix + p,
      p.endsWith("catalog") ? "GET" : "POST",
      headers,
    );
    assert.equal(
      ordinary.headers.get("x-middleware-rewrite"),
      api + prefix + p,
    );
    assert.equal(ordinary.headers.has("x-middleware-override-headers"), false);
  }
});
function request(path: string, method: string, headers = {}) {
  const response = proxy(
    new NextRequest(web + path, {
      method,
      headers: { host: "web.example.test", origin: web, ...headers },
    }),
  );
  assert.ok(response instanceof Response);
  return response;
}

test("keeps local execution off the Web rewrite path", (t) => {
  const previous = process.env.WEB_ORIGIN;
  t.after(() => {
    if (previous === undefined) delete process.env.WEB_ORIGIN;
    else process.env.WEB_ORIGIN = previous;
  });
  process.env.WEB_ORIGIN = web;
  for (const path of [
    "/api/agent/local-execution",
    "/api/agent/LOCAL-EXECUTION/",
    "/api/agent/local-execution?x=1",
    "/api/agent/%6cocal-execution",
  ]) {
    const rejected = request(path, "POST", {
      authorization: "Bearer synthetic",
      "content-type": "application/json",
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.has("x-middleware-rewrite"), false);
    assert.equal(rejected.headers.get("cache-control"), "no-store");
  }
});

test("only the canonical computer devices GET passes the Web rewrite path", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ["WEB_ORIGIN", "API_BASE_URL"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.WEB_ORIGIN = web;
  process.env.API_BASE_URL = api;
  const devices = "/api/agent/computer-use/devices";
  const allowed = request(devices, "GET");
  assert.equal(allowed.headers.get("x-middleware-rewrite"), api + devices);
  const rejected = (
    path: string,
    method: string,
    headers = {},
  ): void => {
    const response = request(path, method, headers);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("x-middleware-rewrite"), false);
  };
  for (const action of ["connect", "poll", "reply", "disconnect", "cancel"])
    rejected("/api/agent/computer-use/" + action, "POST", {
      authorization: "Bearer synthetic",
      "content-type": "application/json",
    });
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"])
    rejected(devices, method);
  for (const alias of [
    "/api/agent/computer-use/devices/",
    "/api/agent/computer-use/devices?x=1",
    "/API/AGENT/COMPUTER-USE/DEVICES",
    "/api/agent/COMPUTER-USE/Devices",
    "/api/agent/computer-use",
    "/api/agent/computer-use/",
    "/api/agent/%63omputer-use/devices",
  ])
    rejected(alias, "GET");
  for (const header of ["x-best-computer-id", "X-Best-Computer-Key"])
    rejected("/api/agent/mcp/approvals", "GET", { [header]: "synthetic" });
});

test("MCP proxy preserves the configured origin, revision and CSRF checks, excluding device exchange", (t) => {
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ["WEB_ORIGIN", "API_BASE_URL"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.WEB_ORIGIN = web;
  process.env.API_BASE_URL = api;
  const decision = root + "approvals/decision";
  const deletion =
    root + "connections/" + crypto.randomUUID() + "?expectedRevision=9";
  for (const [path, method] of [
    [decision, "POST"],
    [deletion, "DELETE"],
    [root + "approvals", "GET"],
  ]) {
    const response = request(path, method);
    assert.equal(response.headers.get("x-middleware-rewrite"), api + path);
    if (method !== "GET")
      assert.equal(response.headers.get("x-middleware-request-origin"), api);
  }
  assert.equal(request(decision, "POST", { origin: api }).status, 403);
  assert.equal(
    request(decision, "POST", { host: "other.invalid" }).status,
    421,
  );
  for (const path of [
    "device-session",
    "DEVICE-SESSION/",
    "device-session?x=1",
    "invoke",
  ]) {
    const response = request(root + path, "POST");
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("x-middleware-rewrite"), false);
  }
  const chat = "/api/agent/conversations/" + crypto.randomUUID() + "/messages";
  assert.equal(
    request(chat, "POST", { "X-Best-Device-Proof": "untrusted" }).status,
    403,
  );
  assert.equal(
    request(chat, "POST").headers.get("x-middleware-rewrite"),
    api + chat,
  );
});
