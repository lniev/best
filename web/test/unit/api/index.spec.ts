import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrorCode, successResponseSchema } from "@best/contracts";
import { z } from "zod";
import { raw, request } from "@/api";
import { getHello } from "@/api/generated";
import { getBrowserClients } from "@/lib/clients";

const origin = "http://web.localhost:4311";
const schema = successResponseSchema(z.number());

function reply(data: unknown, code = 0, status = 200) {
  return Response.json({ code, data, message: "test", requestId: "web" }, { status });
}

test("Web request and Orval share one session, renewal and QueryClient", async (t) => {
  assert.equal(getBrowserClients(), undefined);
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
  const { auth, query } = getBrowserClients()!;
  t.after(() => {
    auth.dispose();
    query.clear();
    Reflect.deleteProperty(globalThis, "window");
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let rotations = 0;
  let active = true;
  let token = "";
  let expiredReplies = 0;
  let attempts = 0;
  const transport = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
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
  assert.equal(await getHello({ baseUrl: origin }), "hello");
  assert.equal(rotations, 1);
  now += 1_000;
  assert.equal(await request("/api/public", { auth: false, baseUrl: origin }), false);
  assert.equal(await getHello({ auth: false, baseUrl: origin }), "anonymous");
  assert.equal(rotations, 1);
  const read = () => request("/api/value", { baseUrl: origin, schema });
  assert.deepEqual(await Promise.all([read(), read(), getHello({ baseUrl: origin })]), [1, 1, "hello"]);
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

  // The caller owns the first raw response, even when another request could renew.
  attempts = 0;
  expiredReplies = 1;
  const controller = new AbortController();
  const response = await raw("/api/value", {
    baseUrl: origin, signal: controller.signal, replay: false,
  });
  assert.equal(response.status, 401);
  assert.equal(response.bodyUsed, false);
  assert.equal((await response.json()).code, ErrorCode.TOKEN_EXPIRED);
  const signal = transport.mock.calls.at(-1)?.arguments[1]?.signal;
  assert.equal(signal?.aborted, false);
  controller.abort();
  assert.equal(signal?.aborted, true);
  assert.equal(attempts, 1);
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
  assert.equal(await getHello({ baseUrl: origin }), "anonymous");
});
