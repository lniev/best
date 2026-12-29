import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  buildTemporaryHistory,
  type TemporaryTurn,
} from "../../../../../src/chat/_components/temporary-chat/use-temporary-chat";
import { sendTemporaryMessage } from "../../../../../src/chat/_lib/chat-transport";
import type { UIMessageChunk } from "ai";
import { createWorkspaceClients } from "../../../../../src/clients";
import { createWorkspaceApi } from "../../../../../src/api";

const origin = "https://web.test";
const turn = (i: number, over: Partial<TemporaryTurn> = {}): TemporaryTurn => ({
  id: `t${i}`,
  content: `q${i}`,
  names: [],
  answer: `a${i}`,
  status: "completed",
  modelId: "m",
  modelName: "m",
  ...over,
});
const frame = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
const headers = {
  "content-type": "text/event-stream; charset=utf-8",
  "x-vercel-ai-ui-message-stream": "v1",
};
function browser(t: TestContext) {
  let marker: string | null = null;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      location: new URL(origin),
      localStorage: {
        getItem: () => marker,
        setItem: (_k: string, n: string) => {
          marker = n;
        },
      },
    }),
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
  });
  return createWorkspaceClients().auth;
}

test("builds ordered history from completed text-only turns only", () => {
  const turns: TemporaryTurn[] = [
    turn(1),
    turn(2, { names: ["secret.pdf"], usage: { input: 10, output: 1, total: 11 } }),
    turn(3, { status: "generating" }),
    turn(4, { status: "stopped" }),
    turn(5, { answer: "  " }),
    turn(6, { status: "failed" }),
    turn(7),
  ];
  assert.deepEqual(buildTemporaryHistory(turns), [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "q7" },
    { role: "assistant", content: "a7" },
  ]);
  assert.equal(buildTemporaryHistory([]), undefined);
  assert(!JSON.stringify(buildTemporaryHistory(turns)).includes("secret.pdf"));
});

test("caps history at 64 pairs and 128000 chars, skipping oversized without truncation", () => {
  const capped = buildTemporaryHistory(
    Array.from({ length: 70 }, (_, i) => turn(i)),
  )!;
  assert.equal(capped.length, 128);
  assert.deepEqual(capped[0], { role: "user", content: "q6" });
  assert.deepEqual(capped.at(-1), { role: "assistant", content: "a69" });
  const huge = turn(1, {
    content: "x".repeat(16000),
    answer: "y".repeat(112001),
  });
  const ok = turn(2, {
    content: "x".repeat(16000),
    answer: "y".repeat(112000),
  });
  assert.deepEqual(buildTemporaryHistory([huge]), undefined);
  assert.deepEqual(buildTemporaryHistory([ok]), [
    { role: "user", content: ok.content },
    { role: "assistant", content: ok.answer },
  ]);
});

test("sendTemporaryMessage posts no-store, replay:false, signal and strict SSE", async (t) => {
  const auth = browser(t);
  const id = crypto.randomUUID();
  const usage = {
    input: 123,
    output: 7,
    total: 130,
    used: 123,
    window: 4096,
  };
  const sse = (tail: string) =>
    new Response(
      frame({ type: "start", messageId: id }) +
        frame({ type: "text-start", id }) +
        frame({ type: "text-delta", id, delta: "你好" }) +
        frame({ type: "data-output-speed", data: 3.5 }) +
        frame({ type: "data-usage", data: usage }) +
        frame({ type: "text-end", id }) +
        frame({ type: "finish", finishReason: "stop" }) +
        tail,
      { headers },
    );
  const adapter = t.mock.method(auth, "fetch", async () => sse("data: [DO"));
  const raw = createWorkspaceApi(auth).raw;
  const stop = new AbortController();
  const input = {
    clientMessageId: crypto.randomUUID(),
    modelId: crypto.randomUUID(),
    content: "问题",
  };
  const bad = await sendTemporaryMessage(raw, input, stop.signal);
  const [url, init] = adapter.mock.calls[0].arguments;
  assert.equal(String(url), `${origin}/api/agent/temporary-messages`);
  assert.equal(init?.method, "POST");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.replay, false);
  assert.ok(init?.signal instanceof AbortSignal);
  assert.equal(init?.signal?.aborted, false);
  assert.deepEqual(JSON.parse(String(init?.body)), input);
  await assert.rejects(bad.pipeTo(new WritableStream()), { kind: "parse" });
  adapter.mock.mockImplementation(async () => sse("data: [DONE]\n\n"));
  const events: UIMessageChunk[] = [];
  const onUsage = t.mock.fn();
  const stream = await sendTemporaryMessage(raw, input, stop.signal, onUsage);
  assert.equal(adapter.mock.calls[1].arguments[1]?.cache, "no-store");
  await stream.pipeTo(
    new WritableStream({
      write(c) {
        events.push(c);
      },
    }),
  );
  assert.equal(events.filter((c) => c.type === "text-delta").length, 1);
  assert.deepEqual(onUsage.mock.calls.map((call) => call.arguments), [
    [id, { ...usage, scope: "turn", estimated: true, tokensPerSecond: 3.5 }],
  ]);
  assert(!events.some((c) => c.type.startsWith("data-")));
  assert.deepEqual(events.at(-1), { type: "finish", finishReason: "stop" });
  assert.equal(adapter.mock.callCount(), 2);
});
