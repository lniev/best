import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { createWorkspaceClients } from "../../../../../src/clients";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../../src/api";
import { useTemporaryChat } from "../../../../../src/chat/_components/temporary-chat/use-temporary-chat";

async function mount(t: TestContext) {
  const frames = new Map<number, FrameRequestCallback>();
  let requested = 0;
  const document = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: new URL("https://web.test"),
    requestAnimationFrame(callback: FrameRequestCallback) {
      const id = requested++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  const root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, tagName: "DIV", nodeName: "DIV", ownerDocument: document,
  }) as unknown as Element);
  const { auth, query } = createWorkspaceClients();
  const api = createWorkspaceApi(auth);
  let owner = { status: "authenticated" as const, user: { id: 4, username: "one" } };
  const listeners = new Set<() => void>();
  const posts: RequestInit[] = [];
  const id = crypto.randomUUID();
  let stream!: ReadableStreamDefaultController<UIMessageChunk>;
  t.mock.method(globalThis, "fetch", () => assert.fail("unmocked temporary chat request"));
  t.mock.method(auth, "getSnapshot", () => owner);
  t.mock.method(auth, "subscribe", (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  t.mock.method(api.api, "listAvailableModels", async () => ({
    list: [{ id: crypto.randomUUID(), name: "演示", isDefault: true }],
  }));
  t.mock.method(auth, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/api/agent/temporary-messages");
    posts.push(init);
    return createUIMessageStreamResponse({
      stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          stream = controller;
          controller.enqueue({ type: "start", messageId: id });
          controller.enqueue({ type: "text-start", id });
          controller.enqueue({ type: "text-delta", id, delta: "首" });
        },
      }),
    });
  });
  let chat!: ReturnType<typeof useTemporaryChat>;
  const dismiss = t.mock.fn();
  function Capture() {
    chat = useTemporaryChat(dismiss);
    return null;
  }
  t.after(async () => {
    root.unmount();
    query.clear();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });
  flushSync(() => root.render(createElement(
    QueryClientProvider, { client: query },
    createElement(WorkspaceApiContext.Provider, { value: api }, createElement(Capture)),
  )));
  async function wait(done: () => boolean) {
    while (!done()) await delay(2, undefined, { signal: t.signal });
  }
  await wait(() => chat.model.kind === "select" && !!chat.model.selected);
  flushSync(() => chat.edit("示例"));
  flushSync(() => chat.send());
  await wait(() => chat.turns.at(-1)?.answer === "首");
  assert.equal(frames.size, 0);
  return {
    frames, posts, dismiss, wait,
    get requested() { return requested; },
    get view() { return chat; },
    delta(delta: string) {
      stream.enqueue({ type: "text-delta", id, delta });
    },
    paint() {
      const callbacks = [...frames.values()];
      frames.clear();
      flushSync(() => callbacks.forEach(callback => callback(performance.now())));
    },
    finish(kind: "completed" | "abort" | "error") {
      if (kind === "completed") {
        stream.enqueue({ type: "data-usage", data: { input: 2, output: 301, total: 303 } });
        stream.enqueue({ type: "text-end", id });
        stream.enqueue({ type: "finish", finishReason: "stop" });
      } else if (kind === "abort") stream.enqueue({ type: "abort" });
      else stream.enqueue({ type: "error", errorText: "failed" });
      stream.close();
    },
    changeSession() {
      flushSync(() => {
        owner = { ...owner };
        for (const listener of listeners) listener();
      });
    },
  };
}

test("temporary chat combines 300 deltas into 60 paints and flushes the tail before the next frame", {
  timeout: 5000,
}, async (t) => {
  const app = await mount(t);
  let expected = "首";
  for (let frame = 0; frame < 60; frame++) {
    for (const delta of ["甲", "乙", "🌙", "丙", "丁"]) app.delta(delta);
    await setImmediate();
    assert.equal(app.frames.size, 1);
    assert.equal(app.view.turns[0].answer, expected);
    app.paint();
    expected += "甲乙🌙丙丁";
    assert.equal(app.view.turns[0].answer, expected);
  }
  assert.equal(app.requested, 60);
  app.delta("尾");
  app.finish("completed");
  await app.wait(() => !app.view.sending);
  assert.equal(app.frames.size, 0);
  assert.equal(app.view.turns[0].status, "completed");
  assert.equal(app.view.turns[0].answer, expected + "尾");
  assert.equal(app.view.turns[0].usage?.total, 303);
  assert.equal(app.posts.length, 1);
});

for (const end of ["abort", "error", "stop", "session"] as const) {
  test("temporary chat discards stale paints on " + end, { timeout: 3000 }, async (t) => {
    const app = await mount(t);
    app.delta("尾");
    await app.wait(() => app.frames.size === 1);
    const callback = [...app.frames.values()][0];
    if (end === "session") app.changeSession();
    else {
      if (end === "stop") flushSync(() => app.view.stop());
      else app.finish(end);
      await app.wait(() => !app.view.sending);
    }
    assert.equal(app.frames.size, 0);
    flushSync(() => callback(performance.now()));
    assert.equal(app.posts.length, 1);
    if (end === "session") {
      assert.equal(app.dismiss.mock.callCount(), 1);
      assert.equal(app.posts[0].signal?.aborted, true);
      assert.deepEqual(app.view.turns, []);
    } else {
      assert.equal(app.view.turns[0].status, end === "error" ? "failed" : "stopped");
      assert.equal(app.view.turns[0].answer, "首尾");
      assert.equal(Boolean(app.view.error), end === "error");
    }
  });
}
