import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionError } from "@best/auth-client";
import { ErrorCode, pageDataSchema, successResponseSchema } from "@best/contracts";
import { z } from "zod";
import { ApiError, HttpError, apiFetch, request, type ErrorResponse } from "@/api";
import { getBrowserClients } from "@/lib/clients";

const success = <T>(data: T) => ({ code: 0, message: "ok", data, requestId: "rid" });
const failure: ErrorResponse = {
  code: ErrorCode.INVALID_PARAMS,
  message: "参数无效",
  errors: [{ field: "page", message: "页码必须大于零" }],
  requestId: "rid",
  data: null,
};
const schema = successResponseSchema(z.number());

test("preserves falsy data, with and without the full response", async (t) => {
  let value: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(success(value)));
  for (value of [null, false, 0, ""]) {
    assert.equal(await request("/api/value"), value);
    assert.equal(await request("/api/value", { returnResponse: false }), value);
    assert.deepEqual(await request("/api/value", { returnResponse: true }), success(value));
  }
});

test("validates the full response once, respects schema transforms and pagination", async (t) => {
  const page = { list: [{ id: "12" }], page: 1, pageSize: 5, total: 1 };
  let calls = 0;
  const pageSchema = successResponseSchema(pageDataSchema(z.object({
    id: z.string().transform(value => { calls++; return Number(value); }),
  })));
  const response = Response.json(success(page));
  const read = t.mock.method(response, "text");
  t.mock.method(globalThis, "fetch", async () => response);
  const result = await request("/api/items", { schema: pageSchema });
  assert.deepEqual(result, { ...page, list: [{ id: 12 }] });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(calls, 1);
});

test("Orval selects the exact status, 2XX or default schema, and unwraps one level", async (t) => {
  const nested = { data: 17 };
  t.mock.method(globalThis, "fetch", async () => Response.json(success(nested), { status: 201 }));
  const valid = successResponseSchema(z.object({ data: z.number() }));
  const invalid = z.never();
  const cases: Record<string, z.ZodType>[] = [
    { "201": valid, "2XX": invalid, default: invalid },
    { "2XX": valid, default: invalid },
    { default: valid },
  ];
  for (const responseSchemas of cases) {
    assert.deepEqual(await apiFetch("/api", { responseSchemas }), nested);
  }
  await assert.rejects(apiFetch("/api", { responseSchemas: { "200": valid } }), {
    kind: "validation", status: 201,
  });
});

test("200 business failures take priority over success validation", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(failure));
  for (const call of [
    () => request("/api/items", { schema }),
    () => request("/api/items", { schema, returnResponse: true }),
    () => apiFetch("/api/items", { responseSchemas: { "200": schema } }),
  ]) {
    await assert.rejects(call(), (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.kind, "business");
      assert.equal(error.status, 200);
      assert.equal(error.code, failure.code);
      assert.equal(error.message, failure.message);
      assert.equal(error.requestId, failure.requestId);
      assert.deepEqual(error.errors, failure.errors);
      return true;
    });
  }
});

test("explicit JSON or a full schema also decodes JSON without a response MIME type", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(success(7))));
  assert.equal(await request("/api", { responseType: "json" }), 7);
  assert.equal(await request("/api", { schema }), 7);
  assert.deepEqual(await request("/api", { returnResponse: true }), success(7));
});

test("keeps new business codes even when the error fields are malformed", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    ...failure, code: 99999, errors: ["invalid"],
  }));
  await assert.rejects(request("/api"), { kind: "business", code: 99999, message: failure.message });
});

test("rejects invalid metadata, missing data, invalid data and thrown validators", async (t) => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (body of [
    { ...success(10), message: "" }, { ...success(10), requestId: null },
    { ...success(10), code: "0" }, success(undefined),
  ]) {
    await assert.rejects(request("/api/value"), { kind: "validation" });
  }
  body = success("not a number");
  await assert.rejects(request("/api/value", { schema }), {
    kind: "validation", requestId: "rid",
  });
  const throws = successResponseSchema(z.string().transform(() => { throw Error("private value"); }));
  await assert.rejects(request("/api/value", { schema: throws }), {
    kind: "validation", message: "响应格式不符合接口约定",
  });
});

test("keeps ordinary JSON intact, including a data property", async (t) => {
  let body: unknown = { data: [1], title: "items" };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await request("/other"), body);
  await assert.rejects(request("/other", { returnResponse: true }), { kind: "validation" });
  body = success(5);
  assert.deepEqual(await request("/other", { responseType: "raw" }), body);
});

test("keeps HTTP error details, legacy instanceof and status even for file requests", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(failure, { status: 400 }));
  await assert.rejects(request("/api/file", { responseType: "blob" }), (error) => {
    assert.ok(error instanceof HttpError && error instanceof ApiError);
    assert.equal(error.kind, "http");
    assert.equal(error.status, 400);
    assert.equal(error.message, failure.message);
    assert.equal(error.code, failure.code);
    assert.deepEqual(error.errors, failure.errors);
    assert.deepEqual(error.data, failure);
    return true;
  });
});

test("distinguishes malformed successful JSON from HTTP errors and non-JSON gateways", async (t) => {
  let status = 502;
  let mime = "text/html";
  t.mock.method(globalThis, "fetch", async () => new Response("<html>gateway</html>", {
    status, headers: { "Content-Type": mime, "X-Request-Id": "header-id" },
  }));
  for (mime of ["text/html", "application/problem+json; charset=utf-8"]) {
    await assert.rejects(request("/api/value"), {
      kind: "http", status, message: "HTTP 502", requestId: "header-id", data: "<html>gateway</html>",
    });
  }
  status = 200;
  await assert.rejects(request("/api/value"), { kind: "parse", status });
});

test("supports getHello, empty responses and explicit text", async (t) => {
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(status === 200 ? "hello" : null, { status }));
  assert.equal(await apiFetch("/api", { responseSchemas: { "200": z.string() } }), "hello");
  assert.equal(await request("/api", { responseType: "text" }), "hello");
  assert.equal(await request("/api", { method: "head" }), undefined);
  for (status of [204, 205]) {
    assert.equal(await request("/api"), undefined);
    assert.equal(await request("/api", { responseType: "void" }), undefined);
  }
});

test("returns files or an unread original stream", async (t) => {
  let response = new Response("file");
  t.mock.method(globalThis, "fetch", async () => response);
  assert.equal(await (await request("/file", { responseType: "blob" })).text(), "file");
  response = new Response("bytes");
  assert.equal(new TextDecoder().decode(await request("/file", { responseType: "arrayBuffer" })), "bytes");
  response = new Response("stream");
  const stream = await request("/file", { responseType: "stream" });
  assert.equal(stream, response.body);
  assert.equal(response.bodyUsed, false);
});

test("appends encoded queries, serializes JSON and preserves user headers and fetch options", async (t) => {
  const env = process.env;
  process.env = { ...env, API_BASE_URL: "https://example.test" };
  t.after(() => { process.env = env; });
  const headers = new Headers({ "X-Test": "test" });
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(success(null)));
  await request("/api/items?q=1#hash", {
    baseUrl: "https://example.test",
    method: "POST", headers, cache: "no-store",
    params: { name: "a & b", tag: [0, false, "", null], skip: undefined },
    body: { enabled: false },
  });
  const [url, init] = mock.mock.calls[0].arguments;
  assert.equal(String(url), "https://example.test/api/items?q=1&name=a+%26+b&tag=0&tag=false&tag=#hash");
  assert.equal(init?.body, '{"enabled":false}');
  assert.equal(init?.cache, "no-store");
  assert.equal(new Headers(init?.headers).get("x-test"), "test");
  assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
  assert.equal(headers.has("content-type"), false);
});

test("preserves native request bodies and delegates multipart boundaries to Fetch", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(success(null)));
  const form = new FormData();
  form.append("key", "text");
  for (const body of [
    form, new URLSearchParams("x=1"), new Blob(["file"]), new Uint8Array([1]),
    new ArrayBuffer(2), new ReadableStream(), "plain",
  ]) {
    await request("/api/upload", {
      method: "POST", body,
      headers: body === form ? { "content-type": "multipart/form-data" } : undefined,
    });
    const init = mock.mock.calls.at(-1)?.arguments[1];
    assert.equal(init?.body, body);
    assert.equal(new Headers(init?.headers).has("content-type"), false);
    if (body instanceof ReadableStream) {
      assert.ok(new Request("https://example.test/", init).body);
    }
    if (body === form) {
      const upload = new Request("https://example.test/", init);
      assert.match(upload.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=.+/);
      assert.equal((await upload.formData()).get("key"), "text");
    }
  }
});

test("normalizes network errors without exposing inputs or retrying, preserves session errors", async (t) => {
  let reason = new TypeError("secret payload");
  const mock = t.mock.method(globalThis, "fetch", async () => { throw reason; });
  await assert.rejects(request("/api?secret", { method: "POST", body: "secret" }), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.kind, "network");
    assert.equal(error.status, 0);
    assert.doesNotMatch(String(error) + JSON.stringify(error), /secret/);
    return true;
  });
  assert.equal(mock.mock.callCount(), 1);
  reason = new SessionError("session");
  await assert.rejects(request("/api"), error => error === reason);
});

test("distinguishes timeouts, active cancellation with custom reasons and pre-aborted signals", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) =>
    new Promise<Response>((_, reject) => {
      const timer = setTimeout(() => reject(Error("signal missing")), 500);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      }, { once: true });
    }));
  await assert.rejects(request("/api", { timeoutMs: 5 }), { kind: "timeout" });
  const controller = new AbortController();
  const pending = request("/api", { signal: controller.signal });
  controller.abort(new DOMException("caller timeout", "TimeoutError"));
  await assert.rejects(pending, { kind: "abort", name: "AbortError" });
  await assert.rejects(request("/api", { signal: controller.signal }), { kind: "abort" });
  assert.equal(mock.mock.callCount(), 2);
});

test("cancellation while reading the response is not a parse or network failure", async (t) => {
  const controller = new AbortController();
  const response = Response.json(success(1));
  t.mock.method(response, "text", async () => {
    controller.abort("custom");
    throw new TypeError("body terminated");
  });
  t.mock.method(globalThis, "fetch", async () => response);
  await assert.rejects(request("/api", { signal: controller.signal }), { kind: "abort", status: 200 });
});

test("only browser same-origin /api requests choose the auth adapter", async (t) => {
  const native = t.mock.method(globalThis, "fetch", async () => new Response("native"));
  const origin = "https://example.test";
  assert.equal(await request("/api", { baseUrl: origin }), "native");
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { location: new URL(origin + "/app") },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const auth = getBrowserClients()!.auth;
  const adapter = t.mock.method(auth, "fetch", async () => new Response("adapter"));
  assert.equal(await request("/api", { baseUrl: "" }), "adapter");
  assert.equal(await request("/api/items", { baseUrl: origin }), "adapter");
  assert.equal(await request("/api", { auth: false, baseUrl: "" }), "native");
  for (const path of [
    "/apiary", "/api/../other", "//other.test/api", "https://example.test:444/api",
    "https://example.test.other.test/api", "/api/auth/refresh",
  ]) {
    assert.equal(await request(path, { baseUrl: "" }), "native");
  }
  await assert.rejects(request("https://example.test@other.test/api"), { kind: "network" });
  await assert.rejects(request("/api", {
    baseUrl: "https://other.test", headers: { Authorization: "private" },
  }), { kind: "network" });
  assert.equal(adapter.mock.callCount(), 2);
  assert.equal(native.mock.callCount(), 8);
});
