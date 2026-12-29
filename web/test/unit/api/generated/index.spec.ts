import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { ApiError } from "@/api";
import { getGetHelloQueryKey, getGetHelloQueryOptions, getHello, useGetHello } from "@/api/generated";
import { createQueryClient, getBrowserClients } from "@/lib/clients";

test("generated queries validate text and keep the last good value after a business failure", async (t) => {
  const client = new QueryClient();
  t.after(() => client.clear());
  const replies = [
    new Response("Hello World!", { headers: { "Content-Type": "text/html" } }),
    Response.json({ code: 10001, message: "Invalid", data: null, requestId: "r1" }),
    Response.json({ data: "wrong shape" }),
  ];
  const transport = t.mock.method(globalThis, "fetch", async () => replies.shift());
  const options = getGetHelloQueryOptions();
  const result: string = await client.fetchQuery(options);
  assert.equal(result, "Hello World!");

  await assert.rejects(client.fetchQuery(options), (error) =>
    error instanceof ApiError && error.kind === "business" && error.code === 10001,
  );
  const state = client.getQueryState(options.queryKey);
  assert.equal(state?.status, "error");
  assert.ok(state?.error instanceof ApiError);
  assert.equal(state.data, result);
  await assert.rejects(getHello(), (error) =>
    error instanceof ApiError && error.kind === "validation",
  );
  assert.equal(transport.mock.callCount(), 3);
});

test("Web SSR keeps greetings and Hook results isolated per QueryClient", async (t) => {
  const env = process.env;
  process.env = { ...env, API_BASE_URL: "https://server.test", NEXT_PUBLIC_API_BASE_URL: "https://public.test" };
  t.after(() => { process.env = env; });
  const transport = t.mock.method(globalThis, "fetch", async (path: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return new Response(String(path));
  });
  const first = createQueryClient();
  const second = createQueryClient();
  t.after(() => { first.clear(); second.clear(); });
  const a = first.fetchQuery(getGetHelloQueryOptions());
  delete process.env.API_BASE_URL;
  const b = second.fetchQuery(getGetHelloQueryOptions());
  assert.deepEqual(await Promise.all([a, b]), ["https://server.test/api", "https://public.test/api"]);

  function Greeting() {
    const query = useGetHello({ query: { select: text => new URL(text).hostname } });
    assert.deepEqual(query.queryKey, getGetHelloQueryKey());
    return query.data;
  }
  const render = (client: QueryClient) =>
    renderToString(createElement(QueryClientProvider, { client }, createElement(Greeting)));
  assert.equal(render(first), "server.test");
  assert.equal(render(second), "public.test");
  assert.equal(transport.mock.callCount(), 2);
  assert.equal(getBrowserClients(), undefined);
});

function useGreetingTypes() {
  const query = useGetHello();
  const text: string | undefined = query.data;
  const length: number = useGetHello({
    query: { initialData: "hi", select: value => value.length },
  }).data;
  // @ts-expect-error Handwritten request() alone can opt into the complete envelope.
  useGetHello({ request: { returnResponse: true } });
  // @ts-expect-error The greeting is text and cannot be unwrapped again.
  void query.data?.data;
  return { text, length };
}

void useGreetingTypes;
