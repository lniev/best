import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ErrorCode, successResponseSchema } from "@best/contracts";
import { z } from "zod";
import { createApiClient, type TransportOptions } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import { createAuthClient } from "@best/auth-client";
import { QueryClient } from "@tanstack/react-query";

const origin = "http://web.localhost:4311";
const schema = successResponseSchema(z.number());

function reply(data: unknown, code = 0, status = 200) {
  return Response.json({ code, data, message: "test", requestId: "web" }, { status });
}

function inBrowser(t: TestContext, onSessionChange = () => {}) {
  let marker: string | null = null;
  const browser = Object.assign(new EventTarget(), {
    location: new URL(origin),
    localStorage: {
      getItem: () => marker,
      setItem: (_key: string, value: string) => { marker = value; },
    },
    navigator: { locks: { request: (_key: string, run: () => Promise<void>) => run() } },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
  const auth = createAuthClient({ app: "web", onSessionChange });
  t.after(() => {
    auth.dispose();
    Reflect.deleteProperty(globalThis, "window");
  });
  return auth;
}

test("request and Orval share the injected session and preserve the app cache policy", async (t) => {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const auth = inBrowser(t, () => query.clear());
  const client = createApiClient({ auth, baseUrl: origin });
  const { request } = client;
  const { getHello } = createGeneratedApi(client);
  t.after(() => query.clear());
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let rotations = 0;
  let active = true;
  let token = "";
  let expiredReplies = 0;
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(typeof input === "string" ? new URL(input, origin) : input, init);
    const path = new URL(req.url).pathname;
    if (path === "/api/auth/refresh") {
      if (!active) return reply(null, ErrorCode.UNAUTHORIZED, 401);
      rotations++;
      token = crypto.randomUUID();
      return reply({
        user: { id: 1, username: "web" }, expiresIn: 900, tokenType: "Bearer", accessToken: token,
      });
    }
    if (path === "/api/auth/logout") {
      active = false;
      return reply(null);
    }
    if (path === "/api/public") return reply(req.headers.has("authorization"));
    attempts++;
    if (expiredReplies > 0) {
      expiredReplies--;
      return reply(null, ErrorCode.TOKEN_EXPIRED, 401);
    }
    const valid = req.headers.get("authorization") === `Bearer ${token}`;
    return path === "/api" ? new Response(valid ? "hello" : "anonymous") : reply(valid ? 1 : 0);
  });

  await Promise.all([auth.restore(), auth.restore()]);
  assert.equal(rotations, 1);
  query.setQueryData(["profile"], 1);
  now += 839_000;
  assert.equal(await getHello(), "hello");
  assert.equal(rotations, 1);
  now += 1_000;
  assert.equal(await request("/api/public", { auth: false, baseUrl: origin }), false);
  assert.equal(rotations, 1);
  const read = () => request("/api/value", { baseUrl: origin, schema });
  assert.deepEqual(await Promise.all([read(), read(), getHello()]), [1, 1, "hello"]);
  assert.equal(rotations, 2);
  assert.equal(query.getQueryData(["profile"]), 1);

  expiredReplies = 1;
  assert.equal(await read(), 1);
  assert.equal(rotations, 3);
  expiredReplies = 2;
  attempts = 0;
  await assert.rejects(query.fetchQuery({ queryKey: ["expired"], queryFn: read }), {
    kind: "http", status: 401, code: ErrorCode.TOKEN_EXPIRED, requestId: "web",
  });
  assert.equal(attempts, 2);
  assert.equal(rotations, 4);

  // A response can already be in asynchronous validation when logout completes.
  const delayed = successResponseSchema(z.number().transform(async (value) => {
    await auth.logout();
    return value;
  }));
  await assert.rejects(request("/api/value", { baseUrl: origin, schema: delayed }), {
    kind: "abort", name: "AbortError",
  });
  assert.equal(query.getQueryCache().getAll().length, 0);
  await auth.restore();
  assert.equal(auth.getSnapshot().status, "anonymous");
  assert.equal(await getHello(), "anonymous");
});

test("raw, streams and replay:false preserve single ownership across the real auth adapter", async (t) => {
  const auth = inBrowser(t);
  const { raw, request, apiFetch } = createApiClient({ auth });
  let rotations = 0;
  let attempts = 0;
  let response = reply(null, ErrorCode.TOKEN_EXPIRED, 401);
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input instanceof URL && input.pathname === "/api/auth/refresh") {
      rotations++;
      return reply({
        user: { id: 1, username: "test" }, expiresIn: 900,
        tokenType: "Bearer", accessToken: crypto.randomUUID(),
      });
    }
    assert.ok(input instanceof Request);
    assert.equal(input.bodyUsed, false);
    assert.equal(new Headers(init?.headers).has("authorization"), true);
    assert.equal("replay" in (init ?? {}), false);
    attempts++;
    return response;
  });
  await auth.restore();
  const requests = t.mock.method(Request.prototype, "clone");
  const responses = t.mock.method(Response.prototype, "clone");
  const first = await raw("/api/report");
  assert.equal(first, response);
  assert.equal(first.bodyUsed, false);
  assert.equal((await first.json()).code, ErrorCode.TOKEN_EXPIRED);

  response = reply(null, ErrorCode.TOKEN_EXPIRED, 401);
  await assert.rejects(request("/api/report", { responseType: "stream" }), { status: 401 });
  assert.equal(response.bodyUsed, false);
  let reads = 0;
  const open = new ReadableStream<Uint8Array>({ pull() { reads++; } }, { highWaterMark: 0 });
  response = new Response(open);
  const stream = await request("/api/report", { responseType: "stream" });
  assert.equal(stream, open);
  assert.equal(stream?.locked, false);
  assert.equal(reads, 0);
  await stream?.cancel();

  for (const options of [
    { method: "POST", body: new ReadableStream() },
    { method: "POST", body: { value: 1 }, replay: false as const },
    { replay: false as const },
  ]) {
    response = reply(null, ErrorCode.TOKEN_EXPIRED, 401);
    await assert.rejects(apiFetch("/api/report", options), { status: 401, code: ErrorCode.TOKEN_EXPIRED });
  }
  assert.equal(attempts, 6);
  assert.equal(rotations, 1);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(responses.mock.callCount(), 0);
});

test("two browser clients never switch identities or leak into the injected native fetch", async (t) => {
  inBrowser(t);
  const create = (app: string) => {
    const snapshot = { status: "authenticated", user: { id: 1, username: app } } as const;
    return createApiClient({
      auth: { fetch: async () => reply(app), getSnapshot: () => snapshot },
      fetch: async () => reply("public-" + app),
    });
  };
  const web = create("web");
  const admin = create("admin");
  assert.deepEqual(await Promise.all([
    web.request("/api/me"), admin.apiFetch("/api/me"), web.apiFetch("/api/me"),
    admin.request("/api/me", { auth: false }), web.request("/api/auth/login"),
  ]), ["web", "admin", "web", "public-admin", "public-web"]);
});

test("SSR uses each request's own base and fetch even when an auth adapter exists", async () => {
  const create = (app: string) => createApiClient({
    baseUrl: "https://" + app + ".test",
    auth: {
      fetch: async () => { throw Error("SSR used browser auth"); },
      getSnapshot: () => ({ status: "anonymous", user: null }),
    },
    fetch: async (url, init) => {
      assert.equal(init?.redirect, "error");
      return reply([app, String(url), new Headers(init?.headers).get("x-scope")]);
    },
  });
  const a = create("one");
  const b = create("two");
  assert.deepEqual(await Promise.all([
    a.request("/api/me", { headers: { "x-scope": "a" } }),
    b.apiFetch("/api/me", { headers: { "x-scope": "b" } }),
    a.request("/api/items"),
  ]), [
    ["one", "https://one.test/api/me", "a"],
    ["two", "https://two.test/api/me", "b"],
    ["one", "https://one.test/api/items", null],
  ]);
});

test("foreign URLs and per-call overrides cannot receive credentials in SSR or the browser", async (t) => {
  const native = t.mock.method(globalThis, "fetch", async () => new Response("external"));
  const injected = t.mock.fn(async () => reply(null));
  const foreign = "https://foreign.test";
  const app = createApiClient({ baseUrl: origin });
  const scoped = createApiClient({ baseUrl: origin, fetch: injected });
  const relative = createApiClient({ fetch: injected });
  for (const path of ["//foreign.test/api", "/\n/foreign.test/api", "/\\foreign.test/api", "file:///api"]) {
    await assert.rejects(relative.raw(path), { kind: "network" });
  }
  const sensitive: TransportOptions[] = [
    { headers: { authorization: "placeholder" } }, { headers: { cookie: "placeholder" } },
    { method: "POST", body: { private: true } }, { params: { private: true } },
    { credentials: "include" }, { auth: false, headers: { "x-app": "test" } },
  ];
  for (const browser of [false, true]) {
    if (browser) inBrowser(t);
    for (const path of [foreign + "/api", "//foreign.test/api", "/\\foreign.test/api"]) {
      await assert.rejects(scoped.raw(path), { kind: "network" });
      for (const options of sensitive) {
        await assert.rejects(app.request(path, options), { kind: "network" });
      }
    }
    await assert.rejects(scoped.request("/api/me", { baseUrl: foreign }), { kind: "network" });
    await assert.rejects(app.request(foreign + "/api?private=1"), { kind: "network" });
  }
  assert.equal(native.mock.callCount(), 0);
  assert.equal(injected.mock.callCount(), 0);
});
