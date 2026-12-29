import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { createRequestGate } from "../../../../src/chat/_lib/chat-request";

const id = crypto.randomUUID();
const assistant = crypto.randomUUID();
const input = { clientMessageId: crypto.randomUUID(), content: "第一问" };

function controlledStream() {
  let stream!: ReadableStreamDefaultController<UIMessageChunk>;
  let signal: AbortSignal | undefined;
  const calls: Parameters<ChatTransport<UIMessage>["sendMessages"]>[0][] = [];
  const transport: ChatTransport<UIMessage> = {
    async reconnectToStream() {
      throw new Error("unexpected reconnect");
    },
    async sendMessages(options) {
      calls.push(options);
      signal = options.abortSignal;
      return new ReadableStream({
        start(controller) {
          stream = controller;
          signal?.addEventListener("abort", () =>
            controller.error(signal?.reason),
          );
        },
      });
    },
  };
  return {
    transport,
    calls,
    aborted: () => signal?.aborted,
    async firstChunk() {
      stream.enqueue({ type: "start", messageId: assistant });
      stream.enqueue({ type: "text-start", id: assistant });
      stream.enqueue({ type: "text-delta", id: assistant, delta: "首段" });
      await new Promise((resolve) => setImmediate(resolve));
    },
    finish() {
      stream.enqueue({ type: "text-end", id: assistant });
      stream.enqueue({ type: "finish", finishReason: "stop" });
      stream.close();
    },
    fail() {
      stream.error(new TypeError("network disconnected"));
    },
  };
}

test("creation promotes the in-flight request once and preserves the first SDK chunk", async () => {
  const gate = createRequestGate();
  const source = controlledStream();
  const request = gate.begin(null, source.transport)!;
  assert.equal(gate.begin(null, source.transport), undefined);
  request.id = id;
  const result = request.send(id, input);
  await source.firstChunk();
  gate.routeChanged(id);
  assert.equal(gate.owns(request), true);
  assert.equal(source.aborted(), false);
  assert.equal(request.chat.lastMessage?.id, assistant);
  assert.equal(request.chat.lastMessage?.parts[0]?.type, "text");
  assert.equal(request.chat.messages.length, 2);
  assert.equal(source.calls.length, 1);
  assert.deepEqual(source.calls[0].body, { conversationId: id, input });
  source.finish();
  assert.equal(await result, "completed");
});

test("leaving during creation prevents a late response from starting generation", async () => {
  const source = controlledStream();
  const gate = createRequestGate();
  const old = gate.begin(null, source.transport)!;
  gate.routeChanged(id);
  assert.equal(old.signal.aborted, true);
  await assert.rejects(old.send(id, input), { name: "AbortError" });
  assert.equal(source.calls.length, 0);
});

test("navigation aborts the old stream and its delayed completion cannot unlock a new one", async () => {
  const source = controlledStream();
  const gate = createRequestGate();
  const old = gate.begin(id, source.transport)!;
  const result = old.send(id, input);
  await source.firstChunk();
  gate.routeChanged(null);
  assert.equal(source.aborted(), true);
  const next = gate.begin(null, source.transport)!;
  assert.equal(await result, "stopped");
  gate.finish(old);
  assert.equal(gate.owns(old), false);
  assert.equal(gate.owns(next), true);
  gate.cancel();
  assert.equal(next.signal.aborted, true);
});

test("manual stop keeps partial text and retry posts only a new client ID and retryOf", async () => {
  const source = controlledStream();
  const gate = createRequestGate();
  const request = gate.begin(id, source.transport)!;
  const result = request.send(id, input);
  await source.firstChunk();
  gate.stop();
  assert.equal(source.aborted(), true);
  assert.equal(await result, "stopped");
  const part = request.chat.lastMessage?.parts[0];
  assert.ok(part?.type === "text" && part.text === "首段");
  gate.finish(request);
  const retry = gate.begin(id, source.transport)!;
  const retryInput = {
    retryOf: assistant,
    clientMessageId: crypto.randomUUID(),
  };
  const retryResult = retry.send(id, retryInput);
  await source.firstChunk();
  assert.equal(source.calls.length, 2);
  assert.deepEqual(source.calls[1].body, {
    conversationId: id,
    input: retryInput,
  });
  assert.deepEqual(source.calls[1].messages, []);
  assert.equal(retry.chat.messages.length, 1);
  source.finish();
  assert.equal(await retryResult, "completed");
});

test("disconnect preserves the assistant and never starts another request", async () => {
  const source = controlledStream();
  const request = createRequestGate().begin(id, source.transport)!;
  const result = request.send(id, input);
  await source.firstChunk();
  source.fail();
  assert.equal(await result, "failed");
  assert.equal(request.chat.lastMessage?.id, assistant);
  assert.equal(source.calls.length, 1);
});
