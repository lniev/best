import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Chat } from "@ai-sdk/react";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import type { ChatMessage } from "@best/contracts";
import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import { listMessages } from "../../../../src/chat/_lib/chat-api";
import { displayParts, messageParts } from "../../../../src/chat/_lib/chat-activity";
import { historyMessages, presentTurn, type Turn } from "../../../../src/chat/_lib/chat-state";
import {
  createChatTransport,
  DuplicateMessageError,
} from "../../../../src/chat/_lib/chat-transport";

const id = crypto.randomUUID();
const conversationId = crypto.randomUUID();
const clientMessageId = crypto.randomUUID();
const createdAt = new Date().toISOString();
const input = { clientMessageId, content: "手选", skillId: crypto.randomUUID(), skillVersion: 1 };
const turn: Turn = { conversationId, input, createdAt, status: "generating" };
const row: ChatMessage = {
  id,
  conversationId,
  clientMessageId,
  createdAt,
  updatedAt: createdAt,
  role: "assistant",
  status: "completed",
  parentId: crypto.randomUUID(),
  content: "先😀后",
  skill: { id: input.skillId, version: 1, name: "换算" },
};
const prefix: UIMessageChunk[] = [
  { type: "start", messageId: id },
  { type: "text-start", id },
  { type: "text-delta", id, delta: "先😀" },
  { type: "text-end", id },
];
const second: UIMessageChunk[] = [
  { type: "text-start", id: id + ":1" },
  { type: "text-delta", id: id + ":1", delta: "后" },
];
const end = { type: "text-end", id: id + ":1" } as const;
const finish = { type: "finish", finishReason: "stop" } as const;
const remote = {
  type: "data-activity",
  id: crypto.randomUUID(),
  data: {
    kind: "mcp",
    connection: "remote",
    service: "时间",
    name: "查询",
    inputCount: 1,
    status: "running",
  },
} as const;
const local = {
  type: "data-activity",
  id: crypto.randomUUID(),
  data: { ...remote.data, connection: "local", status: "pending" },
} as const;
const denied = { ...local, data: { ...local.data, status: "denied" } } as const;
const completed = {
  ...remote,
  data: { ...remote.data, status: "completed", resultBytes: 16, durationMs: 46 },
} as const;
const activities = [completed, denied].map((part) => ({ offset: 3, part }));

function browser(t: TestContext) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL("https://web.test") },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
}

function streamChat(chunks: UIMessageChunk[], open = false) {
  let source!: ReadableStreamDefaultController<UIMessageChunk>;
  let requests = 0;
  const transport = createChatTransport(async (_, init) => {
    assert.deepEqual(init?.body, input);
    assert.equal(init?.replay, false);
    assert.equal(++requests, 1);
    return createUIMessageStreamResponse({
      stream: new ReadableStream({
        start(controller) {
          source = controller;
          for (const chunk of chunks) source.enqueue(chunk);
          if (!open) source.close();
          else init?.signal?.addEventListener("abort", () => source.error(init.signal?.reason));
        },
      }),
    });
  });
  const chat = new Chat({ transport });
  const result = chat.sendMessage({ text: input.content }, { body: { conversationId, input } });
  return {
    chat,
    result,
    push(...events: UIMessageChunk[]) {
      for (const event of events) source.enqueue(event);
    },
    close() {
      source.close();
    },
    current(status: Turn["status"] = "generating") {
      return presentTurn([], { ...turn, status }, chat.lastMessage).at(-1)!;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("SDK updates concurrent requests in place before EOF and after a later text segment", async (t) => {
  browser(t);
  const live = streamChat([...prefix, remote, local, ...second], true);
  await flush();
  const first = live.current();
  assert.equal(first.content, row.content);
  assert.deepEqual(
    first.activities?.map((entry) => entry.part),
    [remote, local],
  );
  live.push(denied, completed, end, finish);
  live.close();
  await live.result;
  assert.equal(live.chat.error, undefined);
  const final = live.current("completed");
  assert.deepEqual(final.activities, activities);
  assert.deepEqual(
    first.activities?.map((entry) => entry.part),
    [remote, local],
  );
  assert.deepEqual(messageParts(final), [
    { type: "text", text: "先😀" },
    completed,
    denied,
    { type: "text", text: "后" },
  ]);
  assert.deepEqual(
    live.chat.lastMessage?.parts.map((part) => part.type),
    ["text", "data-activity", "data-activity", "text"],
  );
});

test("TODO activities use the same in-place state update for live and restored parts", async (t) => {
  browser(t);
  const start = {
    type: "data-activity",
    id: crypto.randomUUID(),
    data: { kind: "todo-list", name: "更新任务清单", status: "running" },
  } as const;
  const complete = {
    ...start,
    data: {
      ...start.data,
      status: "completed" as const,
      todos: [{ content: "核对汇总", status: "in_progress" as const }],
    },
  };
  const live = streamChat([...prefix, start, complete, ...second, end, finish]);
  await live.result;
  assert.equal(live.chat.error, undefined);
  const result = live.current("completed");
  const parts = displayParts(result);
  assert.deepEqual(parts.map((part) => part.type), ["markdown", "todo-list", "markdown"]);
  assert.deepEqual(messageParts({ ...row, parts, partsVersion: 1 }), [
    { type: "text", text: "先😀" }, complete, { type: "text", text: "后" },
  ]);
  assert(!JSON.stringify(messageParts({ ...row, parts, partsVersion: 1, redacted: true })).includes("核对汇总"));
});

test("summary and terminal show only cumulative approved snapshots", async (t) => {
  browser(t);
  const summary = {
    type: "data-activity",
    id: crypto.randomUUID(),
    data: { kind: "reasoning-summary", summary: "公开", status: "running" },
  } as const;
  const terminal = {
    type: "data-activity",
    id: crypto.randomUUID(),
    data: { kind: "terminal", operation: "test", status: "running", output: "逐项" },
  } as const;
  const done = {
    ...summary,
    data: { ...summary.data, summary: "公开摘要", status: "completed" },
  } as const;
  const output = "逐项" + "x".repeat(4094);
  const last = {
    ...terminal,
    data: {
      ...terminal.data,
      output,
      truncated: true,
      status: "failed",
      exitCode: 1,
      error: "execution",
    },
  } as const;
  const live = streamChat([...prefix, summary, done, terminal, last, finish]);
  await live.result;
  assert.equal(live.chat.error, undefined);
  assert.deepEqual(
    live.current("completed").activities?.map((entry) => entry.part),
    [done, last],
  );
});

test("manual stop and interrupted streams settle only open displays without fabricating results", async (t) => {
  browser(t);
  const stop = streamChat([...prefix, remote, local, denied], true);
  await flush();
  await stop.chat.stop();
  await stop.result;
  const checkpoint = { ...row, status: "generating" as const, content: "" };
  const [racing] = presentTurn([checkpoint], { ...turn, status: "stopped" }, stop.chat.lastMessage);
  assert.deepEqual(messageParts(racing), messageParts(stop.current("stopped")));
  assert.deepEqual(messageParts(stop.current("stopped")), [
    { type: "text", text: "先😀" },
    { ...remote, data: { ...remote.data, status: "cancelled" } },
    denied,
  ]);
  for (const suffix of [
    [],
    [{ type: "error", errorText: "private" }],
    [{ type: "abort" }],
  ] as UIMessageChunk[][]) {
    const live = streamChat([...prefix, remote, ...suffix]);
    await live.result;
    const aborted = suffix[0]?.type === "abort";
    const parts = messageParts(live.current(aborted ? "stopped" : "failed"));
    assert.deepEqual(parts[1], {
      ...remote,
      data: { ...remote.data, status: aborted ? "cancelled" : "failed" },
    });
    assert.doesNotMatch(JSON.stringify(parts), /private/);
  }
});

test("future data is discarded, text never becomes an activity, invalid streams fail closed", async (t) => {
  browser(t);
  const future = { type: "data-future", data: { private: "hidden" } } as const;
  const fake = JSON.stringify(remote);
  const safe = streamChat([
    ...prefix,
    future,
    { ...remote, data: { kind: "future", private: true } },
    ...second,
    { type: "text-delta", id: id + ":1", delta: fake },
    end,
    finish,
  ]);
  await safe.result;
  assert.equal(safe.chat.error, undefined);
  assert.deepEqual(messageParts(safe.current()), [{ type: "text", text: row.content + fake }]);
  assert.doesNotMatch(JSON.stringify(safe.chat.lastMessage), /hidden/);
  for (const events of [
    [completed],
    [remote],
    [remote, completed, completed],
    [remote, { ...completed, data: { ...completed.data, service: "另一服务" } }],
    [{ ...remote, transient: true }, completed],
    [{ ...remote, data: { ...remote.data, args: "private" } }, completed],
    [
      { ...remote, id },
      { ...completed, id },
    ],
    [remote, ...second, local, denied, completed, end],
    [...second, end],
    [remote, completed, { type: "text-start", id: id + ":2" }, { type: "text-end", id: id + ":2" }],
    [{ type: "reasoning-start", id }],
    [{ type: "tool-input-start", toolCallId: id, toolName: "private" }],
    Array.from({ length: 161 }, () => ({ ...remote, id: crypto.randomUUID() })),
    Array.from({ length: 641 }, () => future),
  ] as UIMessageChunk[][]) {
    const live = streamChat([...prefix, ...events, finish]);
    await live.result;
    assert.match(live.chat.error?.message ?? "", /传输中断/);
    assert.doesNotMatch(JSON.stringify(live.chat.lastMessage), /private|hidden/);
  }
});

test("generated GET, duplicate and paging retain display order, filter future parts and enforce redaction", async (t) => {
  browser(t);
  const stored = { ...row, activities };
  const fresh = { ...row, status: "failed" as const, redacted: true as const, content: "" };
  const future = { offset: 0, part: { ...remote, data: { kind: "future", raw: "hidden" } } };
  let record: unknown = { ...row, activities: [future, ...activities] };
  const response = (data: unknown) =>
    Response.json({ code: 0, message: "ok", requestId: "history", data });
  let calls = 0;
  const api = createGeneratedApi(
    createApiClient({
      baseUrl: window.location.origin,
      fetch: async (_, init) => {
        calls++;
        assert.equal(init?.method, "GET");
        return response({ list: [record], nextCursor: null });
      },
    }),
  );
  const read = () => listMessages(api, conversationId, { limit: 10 }, new AbortController().signal);
  const page = await read();
  assert.deepEqual(page.list, [stored]);
  assert.deepEqual(messageParts(page.list[0]), [
    { type: "text", text: "先😀" },
    completed,
    denied,
    { type: "text", text: "后" },
  ]);
  const chat = new Chat({ transport: createChatTransport(async () => response(record)) });
  await chat.sendMessage(undefined, { body: { conversationId, input } });
  assert.ok(chat.error instanceof DuplicateMessageError);
  assert.deepEqual(chat.error.existing, stored);
  assert.equal(chat.messages.length, 0);
  record = fresh;
  const redacted = await read();
  for (const pages of [
    [page, redacted],
    [redacted, page],
  ]) {
    const history = historyMessages(conversationId, pages);
    assert.deepEqual(history, [fresh]);
    assert.deepEqual(
      presentTurn(history, turn, {
        id,
        role: "assistant",
        parts: [{ type: "text", text: "private" }, remote],
      }),
      [fresh],
    );
    assert.deepEqual(presentTurn(history, { ...turn, existing: stored }), [fresh]);
    assert.deepEqual(presentTurn([stored], { ...turn, existing: fresh }), [fresh]);
    assert.deepEqual(messageParts(history[0]), []);
  }
  assert.equal(calls, 2);
  for (const change of [
    { redacted: true },
    { activities: [activities[0], activities[0]] },
    { activities: [{ offset: 2, part: completed }] },
    {
      activities: [
        { offset: 0, part: { ...completed, data: { ...completed.data, args: "private" } } },
      ],
    },
  ]) {
    record = { ...stored, ...change };
    await assert.rejects(read(), { kind: "validation" });
  }
});
