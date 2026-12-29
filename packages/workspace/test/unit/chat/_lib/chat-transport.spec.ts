import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Chat } from "@ai-sdk/react";
import { ErrorCode, type ChatMessage } from "@best/contracts";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { ApiError, HttpError } from "@best/api-client";
import {
  createChatTransport,
  DuplicateMessageError,
  SkillError,
} from "../../../../src/chat/_lib/chat-transport";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi } from "../../../../src/api";

const origin = "https://web.test";
const conversationId = crypto.randomUUID();
const id = crypto.randomUUID();
const input = { clientMessageId: crypto.randomUUID(), content: "  问题\n" };
const args: Parameters<
  ReturnType<typeof createChatTransport>["sendMessages"]
>[0] = {
  chatId: "local",
  trigger: "submit-message",
  messageId: undefined,
  abortSignal: undefined,
  messages: [
    {
      role: "user",
      id: "local",
      parts: [{ type: "text", text: "private history" }],
    },
  ],
  headers: { Authorization: "untrusted", "X-Extra": "ignored" },
  metadata: { private: true },
  body: { conversationId, input, extra: "ignored" },
};
const start = { type: "start", messageId: id } as const;
const textStart = { type: "text-start", id } as const;
const delta = { type: "text-delta", id, delta: "你好🌙" } as const;
const textEnd = { type: "text-end", id } as const;
const finish = { type: "finish", finishReason: "stop" } as const;
const first = [start, textStart, delta];
const headers = {
  "content-type": "text/event-stream; charset=utf-8",
  "x-vercel-ai-ui-message-stream": "v1",
};
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const done = "data: [DONE]\n\n";
const success = (data: unknown) => ({
  code: 0,
  message: "ok",
  requestId: "rid",
  data,
});

function browser(t: TestContext) {
  let marker: string | null = null;
  const value = Object.assign(new EventTarget(), {
    location: new URL(origin),
    localStorage: {
      getItem: () => marker,
      setItem: (_key: string, next: string) => {
        marker = next;
      },
    },
    navigator: {
      locks: { request: (_key: string, run: () => Promise<void>) => run() },
    },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  return createWorkspaceClients().auth;
}

function respond(t: TestContext, reply: () => Response) {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("bypassed Web authentication"),
  );
  const auth = browser(t);
  const adapter = t.mock.method(auth, "fetch", async () => reply());
  return { adapter, raw: createWorkspaceApi(auth).raw };
}

test(
  "delivers server ID and split UTF-8 deltas before EOF and only posts validated input",
  {
    timeout: 3000,
  },
  async (t) => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream({
        start(c) {
          source = c;
        },
      }),
      { headers },
    );
    const { adapter, raw } = respond(t, () => response);
    const transport = createChatTransport(raw);
    const reader = (await transport.sendMessages(args)).getReader();
    const [url, init] = adapter.mock.calls[0].arguments;
    assert.equal(
      String(url),
      `${origin}/api/agent/conversations/${conversationId}/messages`,
    );
    assert.equal(init?.method, "POST");
    assert.equal(init?.replay, false);
    assert.equal(init?.body, JSON.stringify(input));
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    assert.equal(new Headers(init?.headers).get("x-extra"), null);
    assert.equal(
      new Headers(init?.headers).get("content-type"),
      "application/json",
    );
    const enqueue = (text: string) => {
      for (const byte of new TextEncoder().encode(text))
        source.enqueue(Uint8Array.of(byte));
    };
    enqueue(first.map(frame).join("").replaceAll("\n", "\r\n"));
    for (const event of first)
      assert.deepEqual((await reader.read()).value, event);
    const next = { ...delta, delta: "\n第二段" };
    enqueue([next, textEnd, finish].map(frame).join("") + done);
    source.close();
    for (const event of [next, textEnd, finish])
      assert.deepEqual((await reader.read()).value, event);
    assert.equal((await reader.read()).done, true);
    assert.equal(
      await transport.reconnectToStream({ chatId: conversationId }),
      null,
    );
    assert.equal(adapter.mock.callCount(), 1);
  },
);

test("cloud speed is optional, strictly paired and only published on valid completion", async (t) => {
  const usage = { type: "data-usage", data: { input: 60, output: 8, total: 68 } };
  const speed = { type: "data-output-speed", data: 12.5 };
  let body = "";
  const { raw } = respond(t, () => new Response(body, { headers }));
  const report = t.mock.fn();
  const transport = createChatTransport(raw, undefined, report);
  async function read(items: unknown[], tail = done) {
    body = [...first, ...items, textEnd, finish].map(frame).join("") + tail;
    const stream = await transport.sendMessages(args);
    return stream.pipeTo(new WritableStream());
  }
  for (const items of [
    [speed],
    [speed, speed, usage],
    [speed, delta, usage],
    [usage, speed],
    [usage, usage],
    [{ ...speed, data: 0 }, usage],
    [{ ...speed, extra: true }, usage],
    [{ ...usage, data: { ...usage.data, tokensPerSecond: 4 } }],
  ])
    await assert.rejects(read(items), { kind: "parse" });
  await assert.rejects(read([speed, usage], ""), { kind: "parse" });
  assert.equal(report.mock.callCount(), 0);
  await read([usage]);
  await read([speed, usage]);
  assert.deepEqual(report.mock.calls.map((call) => call.arguments), [
    [id, { ...usage.data, scope: "turn" }],
    [id, { ...usage.data, scope: "turn", tokensPerSecond: 12.5 }],
  ]);
});

test("explicit retry sends a fresh ID and retryOf only and reads the SDK's v1 response", async (t) => {
  const retry = {
    clientMessageId: crypto.randomUUID(),
    retryOf: crypto.randomUUID(),
  };
  const events = [...first, textEnd, finish];
  const { adapter, raw } = respond(t, () =>
    createUIMessageStreamResponse({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const event of events) controller.enqueue(event);
          controller.close();
        },
      }),
    }),
  );
  const stream = await createChatTransport(raw).sendMessages({
    ...args,
    trigger: "regenerate-message",
    body: { conversationId, input: retry },
  });
  const received: UIMessageChunk[] = [];
  await stream.pipeTo(
    new WritableStream({
      write(chunk) {
        received.push(chunk);
      },
    }),
  );
  assert.deepEqual(received, events);
  assert.equal(adapter.mock.calls[0].arguments[1]?.body, JSON.stringify(retry));
  assert.equal(adapter.mock.callCount(), 1);
});

test("the React SDK keeps the retry's assistant ID and partial text and reports its actual outcome", async (t) => {
  let ending = "";
  const { adapter, raw } = respond(
    t,
    () => new Response(first.map(frame).join("") + ending, { headers }),
  );
  for (const [suffix, expected] of [
    [frame(textEnd) + frame(finish) + done, "stop"],
    [frame({ type: "abort" }) + done, "aborted"],
    [frame({ type: "error", errorText: "internal" }) + done, "failed"],
    [done, "failed"],
  ] as const) {
    ending = suffix;
    let outcome: string | undefined;
    const chat = new Chat({
      transport: createChatTransport(raw),
      onFinish({ isAbort, isError, finishReason }) {
        outcome = isAbort ? "aborted" : isError ? "failed" : finishReason;
      },
    });
    const retry = {
      clientMessageId: crypto.randomUUID(),
      retryOf: crypto.randomUUID(),
    };
    await chat.sendMessage(undefined, {
      body: { conversationId, input: retry },
    });
    assert.equal(outcome, expected);
    assert.equal(chat.messages.length, 1);
    assert.equal(chat.messages[0].id, id);
    const part = chat.messages[0].parts[0];
    assert.equal(part.type, "text");
    assert.equal(part.text, delta.delta);
  }
  assert.equal(adapter.mock.callCount(), 4);
});

test("invalid IDs, ambiguous input, extra input fields and pre-aborted sends make no requests", async (t) => {
  const { adapter, raw } = respond(t, () => new Response());
  const transport = createChatTransport(raw);
  for (const body of [
    undefined,
    { conversationId: "../auth", input },
    { conversationId, input: { ...input, content: " " } },
    { conversationId, input: { ...input, retryOf: id } },
    { conversationId, input: { ...input, messages: [] } },
    { conversationId, input: { ...input, skillId: id } },
    { conversationId, input: { ...input, skillVersion: 1 } },
    {
      conversationId,
      input: {
        ...input,
        skillId: id,
        skillVersion: 1,
        instructions: "private",
      },
    },
    {
      conversationId,
      input: { clientMessageId: id, retryOf: id, skillId: id, skillVersion: 1 },
    },
  ]) {
    await assert.rejects(transport.sendMessages({ ...args, body }), {
      kind: "validation",
    });
  }
  await assert.rejects(
    transport.sendMessages({ ...args, abortSignal: AbortSignal.abort() }),
    {
      name: "AbortError",
    },
  );
  assert.equal(adapter.mock.callCount(), 0);
});

test("200 JSON exposes only matching existing assistant messages and never starts another send", async (t) => {
  const existing: ChatMessage = {
    id,
    conversationId,
    role: "assistant",
    clientMessageId: input.clientMessageId,
    parentId: crypto.randomUUID(),
    status: "generating",
    content: "片段",
    skill: { id: crypto.randomUUID(), version: 2, name: "历史名称" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  let data: unknown = existing;
  const { adapter, raw } = respond(t, () => Response.json(success(data)));
  const transport = createChatTransport(raw);
  await assert.rejects(transport.sendMessages(args), (error) => {
    assert.ok(error instanceof DuplicateMessageError);
    assert.deepEqual(error.existing, existing);
    return true;
  });
  assert.equal(adapter.mock.callCount(), 1);
  for (data of [
    {},
    { ...existing, role: "user" },
    { ...existing, conversationId: crypto.randomUUID() },
    { ...existing, clientMessageId: crypto.randomUUID() },
  ]) {
    await assert.rejects(transport.sendMessages(args), { kind: "validation" });
  }
  assert.equal(adapter.mock.callCount(), 5);
});

test("preserves HTTP status, business code and request ID without replay or reconnection", async (t) => {
  const failure = {
    code: ErrorCode.TOO_MANY_REQUESTS,
    message: "稍后再试",
    requestId: "rid",
    data: null,
  };
  let response = Response.json(failure, { status: 429 });
  const { adapter, raw } = respond(t, () => response);
  const transport = createChatTransport(raw);
  await assert.rejects(transport.sendMessages(args), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 429);
    assert.equal(error.code, failure.code);
    assert.equal(error.requestId, "rid");
    return true;
  });
  response = Response.json(failure);
  await assert.rejects(transport.sendMessages(args), {
    kind: "business",
    code: failure.code,
  });
  response = new Response("gateway", { status: 502 });
  await assert.rejects(transport.sendMessages(args), {
    kind: "http",
    status: 502,
  });
  response = new Response(done, {
    headers: { "content-type": "text/event-stream" },
  });
  await assert.rejects(transport.sendMessages(args), { kind: "parse" });
  response = new Response(null, { headers });
  await assert.rejects(transport.sendMessages(args), { kind: "parse" });
  assert.equal(adapter.mock.callCount(), 5);
});

test("invalid or interrupted streams keep the first delta without emitting finish or replaying", async (t) => {
  let ending = "";
  const { adapter, raw } = respond(
    t,
    () => new Response(first.map(frame).join("") + ending, { headers }),
  );
  const cases = [
    ["", "parse"],
    [done, "parse"],
    [frame(textEnd) + done, "parse"],
    [frame(textEnd) + frame(finish), "parse"],
    [frame(textEnd) + frame(finish) + "data: [DO", "parse"],
    [frame(finish) + done, "parse"],
    [frame({ ...delta, id: crypto.randomUUID() }) + done, "parse"],
    ["data: {invalid}\n\n" + done, "parse"],
    [frame({ ...delta, delta: 42 }) + done, "parse"],
    [
      frame(textEnd) + frame({ ...finish, finishReason: "error" }) + done,
      "parse",
    ],
    [frame({ type: "error", errorText: "internal" }) + done, "business"],
    [frame({ type: "abort" }) + done, "abort"],
  ] as const;
  for (const [suffix, kind] of cases) {
    ending = suffix;
    const reader = (
      await createChatTransport(raw).sendMessages(args)
    ).getReader();
    for (const event of first)
      assert.deepEqual((await reader.read()).value, event);
    await assert.rejects(
      async () => {
        if (suffix.startsWith(frame(textEnd)))
          assert.deepEqual((await reader.read()).value, textEnd);
        await reader.read();
      },
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.kind, kind);
        assert.doesNotMatch(error.message, /internal/);
        if (kind === "abort") assert.equal(error.name, "AbortError");
        return true;
      },
    );
  }
  assert.equal(adapter.mock.callCount(), cases.length);
});

test("only the exact skill failures are exposed, never generic conflicts or arbitrary SSE text", async (t) => {
  let response = Response.json(
    { message: "技能不可用或已变更，请重新选择" },
    { status: 409 },
  );
  const { adapter, raw } = respond(t, () => response);
  const transport = createChatTransport(raw);
  await assert.rejects(transport.sendMessages(args), HttpError);
  response = Response.json(
    {},
    { status: 400, headers: { "X-Chat-Error": "skill-unavailable" } },
  );
  await assert.rejects(transport.sendMessages(args), HttpError);
  for (const errorText of [
    "技能不可用或已变更，请重新选择",
    "技能内容过长，请精简后重试",
    "技能内容过长，请精简后重试 private",
  ]) {
    response = new Response(
      frame(start) + frame({ type: "error", errorText }) + done,
      { headers },
    );
    const reader = (await transport.sendMessages(args)).getReader();
    await reader.read();
    await assert.rejects(reader.read(), (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error instanceof SkillError, !errorText.includes("private"));
      assert.equal(
        error.message,
        errorText.includes("private") ? "回答生成失败" : errorText,
      );
      return true;
    });
  }
  assert.equal(adapter.mock.callCount(), 5);
});

test("a network failure after the first delta is surfaced without reconnecting", async (t) => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const { adapter, raw } = respond(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            source = c;
            c.enqueue(new TextEncoder().encode(first.map(frame).join("")));
          },
        }),
        { headers },
      ),
  );
  const transport = createChatTransport(raw);
  const reader = (await transport.sendMessages(args)).getReader();
  for (const event of first)
    assert.deepEqual((await reader.read()).value, event);
  source.error(new TypeError("network disconnected"));
  await assert.rejects(reader.read(), TypeError);
  assert.equal(
    await transport.reconnectToStream({ chatId: conversationId }),
    null,
  );
  assert.equal(adapter.mock.callCount(), 1);
});

test("stopping before headers aborts the one pending authenticated request", async (t) => {
  const auth = browser(t);
  const { raw } = createWorkspaceApi(auth);
  const adapter = t.mock.method(
    auth,
    "fetch",
    (_url: unknown, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      }),
  );
  const stop = new AbortController();
  const pending = createChatTransport(raw).sendMessages({
    ...args,
    abortSignal: stop.signal,
  });
  stop.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(adapter.mock.callCount(), 1);
});

for (const method of ["stop", "reader.cancel"] as const) {
  test(
    `${method} during generation cancels both network and response body`,
    { timeout: 3000 },
    async (t) => {
      const stop = new AbortController();
      const cancelled = Promise.withResolvers<void>();
      const { adapter, raw } = respond(
        t,
        () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode(first.map(frame).join("")));
              },
              cancel() {
                cancelled.resolve();
              },
            }),
            { headers },
          ),
      );
      const reader = (
        await createChatTransport(raw).sendMessages({
          ...args,
          abortSignal: stop.signal,
        })
      ).getReader();
      for (const event of first)
        assert.deepEqual((await reader.read()).value, event);
      const signal = adapter.mock.calls[0].arguments[1]?.signal;
      assert.equal(signal?.aborted, false);
      if (method === "stop") {
        const pending = reader.read();
        stop.abort();
        await assert.rejects(pending, { name: "AbortError" });
      } else {
        await reader.cancel();
      }
      await cancelled.promise;
      assert.equal(signal?.aborted, true);
      assert.equal(adapter.mock.callCount(), 1);
    },
  );
}

test(
  "Web auth never refreshes and resends a 401, and logout interrupts the next stream",
  {
    timeout: 3000,
  },
  async (t) => {
    const auth = browser(t);
    const { raw } = createWorkspaceApi(auth);
    const paths: string[] = [];
    const token = crypto.randomUUID();
    let network: AbortSignal | undefined;
    t.mock.method(
      globalThis,
      "fetch",
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(url, init);
        const path = new URL(request.url).pathname;
        paths.push(path);
        if (path === "/api/auth/refresh") {
          return Response.json(
            success({
              user: { id: 1, username: "web" },
              expiresIn: 900,
              tokenType: "Bearer",
              accessToken: token,
            }),
          );
        }
        if (path === "/api/auth/logout") return Response.json(success(null));
        assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
        assert.deepEqual(await request.json(), input);
        if (paths.length === 2) {
          return Response.json(
            {
              code: ErrorCode.TOKEN_EXPIRED,
              data: null,
              message: "expired",
              requestId: "rid",
            },
            { status: 401 },
          );
        }
        network = request.signal;
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(first.map(frame).join("")));
              request.signal.addEventListener(
                "abort",
                () => c.error(request.signal.reason),
                { once: true },
              );
            },
          }),
          { headers },
        );
      },
    );
    await auth.restore();
    const transport = createChatTransport(raw);
    const path = `/api/agent/conversations/${conversationId}/messages`;
    await assert.rejects(transport.sendMessages(args), {
      status: 401,
      code: ErrorCode.TOKEN_EXPIRED,
    });
    assert.deepEqual(paths, ["/api/auth/refresh", path]);
    const reader = (await transport.sendMessages(args)).getReader();
    for (const event of first)
      assert.deepEqual((await reader.read()).value, event);
    const interrupted = assert.rejects(reader.read(), { name: "AbortError" });
    await auth.logout();
    await interrupted;
    assert.equal(network?.aborted, true);
    assert.deepEqual(paths, [
      "/api/auth/refresh",
      path,
      path,
      "/api/auth/logout",
    ]);
  },
);

test("plugin POST has no retry or fallback and rejects mismatched original frames and duplicates", async (t) => {
  const pluginSelection = {
    installationId: crypto.randomUUID(),
    expectedRevisionId: crypto.randomUUID(),
    expectedVersion: 4,
    tools: [
      {
        ref: "listEvents",
        linkId: crypto.randomUUID(),
        toolId: "mcp.t00000000000040008000000000000001@2",
        revision: 7,
      },
    ],
  };
  const body = { conversationId, input: { ...input, pluginSelection } };
  let reply: Response;
  const { adapter, raw } = respond(t, () => reply);
  let activities = 0;
  const transport = createChatTransport(raw, () => activities++);
  for (const invalid of [
    { ...body.input, retryOf: id },
    { ...body.input, pluginSelection: undefined },
    {
      ...body.input,
      mcpSelection: { toolIds: [pluginSelection.tools[0].toolId] },
    },
  ]) {
    await assert.rejects(
      transport.sendMessages({
        ...args,
        body: { conversationId, input: invalid },
      }),
    );
  }
  await assert.rejects(
    transport.sendMessages({ ...args, body, trigger: "regenerate-message" }),
  );
  assert.equal(adapter.mock.callCount(), 0);
  for (const extra of [
    { ...start, output: {} },
    {
      type: "data-activity",
      id: crypto.randomUUID(),
      data: { kind: "future", output: {} },
    },
    { ...delta, arguments: {} },
  ]) {
    const events =
      extra.type === "start"
        ? [extra, textStart, delta, textEnd, finish]
        : [...first, textEnd, extra, finish];
    reply = new Response(events.map(frame).join("") + done, { headers });
    const stream = await transport.sendMessages({ ...args, body });
    await assert.rejects(stream.pipeTo(new WritableStream()), {
      kind: "parse",
    });
  }
  const row = {
    id,
    conversationId,
    role: "assistant",
    clientMessageId: input.clientMessageId,
    parentId: crypto.randomUUID(),
    status: "completed",
    content: "已回答",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  for (const bad of [
    { ...success(row), extra: 1 },
    success({ ...row, output: {} }),
    success({
      ...row,
      status: "failed",
      redacted: true,
      retryable: true,
      content: "",
    }),
    success({
      ...row,
      activities: [{ offset: 0, part: { type: "data-unknown", data: {} } }],
    }),
  ]) {
    reply = Response.json(bad);
    await assert.rejects(transport.sendMessages({ ...args, body }), {
      kind: "validation",
    });
  }
  reply = Response.json(success(row));
  await assert.rejects(
    transport.sendMessages({ ...args, body }),
    DuplicateMessageError,
  );
  assert.equal(activities, 0);
  assert.equal(adapter.mock.callCount(), 8);
  for (const {
    arguments: [path, init],
  } of adapter.mock.calls) {
    assert.equal(
      String(path),
      origin +
        "/api/agent/conversations/" +
        conversationId +
        "/plugin-messages",
    );
    assert.equal(init?.replay, false);
    assert.deepEqual(JSON.parse(String(init?.body)), body.input);
  }
});
