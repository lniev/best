import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";
import { useSummaryTranslation } from "../../../../src/chat/_hooks/use-summary-translation";

const summary = "Checking **the graph**.\n\n- No file changed.";
const original = "正在检查**图表**。\n\n- 未更改文件。";
const primary = { id: crypto.randomUUID(), name: "DeepSeek Flash" };
const other = { id: crypto.randomUUID(), name: "另一翻译模型" };
const lookupPath = "/api/agent/translation-model";

function selection(model: typeof primary | null = primary) {
  return Response.json({ code: 0, message: "ok", requestId: "test", data: { model } });
}

function answer(markdown = original, complete = true) {
  const id = crypto.randomUUID();
  const frames = [
    { type: "start", messageId: id },
    { type: "text-start", id },
    { type: "text-delta", id, delta: markdown.slice(0, 3) },
    { type: "text-delta", id, delta: markdown.slice(3) },
    { type: "text-end", id },
    { type: "finish", finishReason: "stop" },
  ];
  return new Response(
    frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") +
      (complete ? "data: [DONE]\n\n" : ""),
    {
      headers: {
        "content-type": "text/event-stream",
        "x-vercel-ai-ui-message-stream": "v1",
      },
    },
  );
}

function mount(t: TestContext, context = true) {
  const document = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: new URL("https://web.test"),
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
  });
  const root = createRoot(container as unknown as Element);
  const { auth, query } = createWorkspaceClients();
  const services = createWorkspaceApi(auth);
  let user: ReturnType<typeof auth.getSnapshot> = {
    status: "authenticated", user: { id: 1, username: "one" },
  };
  const listeners = new Set<() => void>();
  t.mock.method(auth, "getSnapshot", () => user);
  t.mock.method(auth, "subscribe", (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network access"));
  const calls: { path: string; init: RequestInit & { replay?: boolean } }[] = [];
  let respond = (path: string): Response | Promise<Response> =>
    path === lookupPath ? selection() : answer();
  t.mock.method(auth, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, init });
    return respond(path);
  });

  const changes: (string | undefined)[] = [];
  let translation: ReturnType<typeof useSummaryTranslation>;
  function Capture({ text }: { text: string }) {
    translation = useSummaryTranslation(text, value => changes.push(value));
    return null;
  }
  function render(text = summary) {
    flushSync(() => root.render(createElement(
      WorkspaceApiContext.Provider,
      { value: context ? services : null },
      createElement(Capture, { text }),
    )));
  }
  render();
  function unmount() {
    root.unmount();
  }
  t.after(async () => {
    unmount();
    query.clear();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });
  return {
    calls, changes, render, unmount,
    get view() { return translation; },
    get active() { return translation!; },
    respond(next: typeof respond) { respond = next; },
    changeSession(logout = false) {
      flushSync(() => {
        user = logout ? { status: "anonymous", user: null } : { ...user };
        for (const listener of listeners) listener();
      });
    },
  };
}

test("starts with no traffic, asks before the only POST, and toggles cached Markdown locally", async (t) => {
  const app = mount(t);
  assert.equal(app.calls.length, 0);
  await Promise.all([app.active.prepare(), app.active.prepare()]);
  await setImmediate();
  const pending = app.active;
  assert(pending.step.phase === "confirm");
  assert.equal(pending.step.model.id, primary.id);
  assert.equal(pending.step.model.name, primary.name);
  assert.deepEqual(app.calls.map(c => c.path), [lookupPath]);
  assert.equal(app.calls[0].init.method, "GET");
  assert.equal(app.calls[0].init.cache, "no-store");
  assert.equal(app.calls[0].init.body, undefined);
  assert.equal(app.calls[0].init.replay, false);
  assert.deepEqual(app.changes, []);
  await Promise.all([pending.confirm(), pending.confirm()]);
  await setImmediate();
  const { path, init } = app.calls[1];
  assert.equal(path, "/api/agent/temporary-messages");
  assert.equal(init.method, "POST");
  assert.equal(init.replay, false);
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
  const body = JSON.parse(String(init.body));
  assert.deepEqual(Object.keys(body).sort(), ["clientMessageId", "content", "modelId", "purpose"]);
  assert.equal(body.purpose, "translation");
  assert.equal(body.modelId, primary.id);
  assert.ok(body.content.endsWith(summary));
  assert.deepEqual(app.changes, [original]);
  flushSync(() => app.active.toggle());
  flushSync(() => app.active.toggle());
  assert.deepEqual(app.changes, [original, undefined, original]);
  assert.equal(app.calls.length, 2);
  app.changeSession();
  assert.equal(app.active.step.phase, "idle");
  assert.deepEqual(app.changes, [original, undefined, original, undefined]);
});

test("hides without a workspace", (t) => {
  const app = mount(t, false);
  assert.equal(app.view, undefined);
  assert.deepEqual(app.calls, []);
});

test("signing out cancels the directory read and never opens a late confirmation", async (t) => {
  const app = mount(t);
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  app.respond(() => pending);
  const lookup = app.active.prepare();
  await setImmediate();
  app.changeSession(true);
  assert.equal(app.calls[0].init.signal?.aborted, true);
  release(selection());
  await lookup;
  assert.equal(app.view, undefined);
  assert.equal(app.calls.length, 1);
  assert.deepEqual(app.changes, []);
});

test("stopping an open stream discards its partial translation", { timeout: 3000 }, async (t) => {
  const app = mount(t);
  await app.active.prepare();
  await setImmediate();
  const id = crypto.randomUUID();
  const stopped = t.mock.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const parts = [
        { type: "start", messageId: id },
        { type: "text-start", id },
        { type: "text-delta", id, delta: "未完成的翻译" },
      ];
      controller.enqueue(new TextEncoder().encode(
        parts.map(part => "data: " + JSON.stringify(part) + "\n\n").join(""),
      ));
    },
    cancel: stopped,
  });
  app.respond(() => new Response(stream, { headers: answer().headers }));
  const generating = app.active.confirm();
  await setImmediate();
  assert.equal(app.active.step.phase, "sending");
  assert.deepEqual(app.changes, []);
  flushSync(() => app.active.cancel());
  await generating;
  assert.equal(stopped.mock.callCount(), 1);
  assert.equal(app.active.step.phase, "idle");
  assert.deepEqual(app.changes, []);
});

test("invalid summaries and missing models never produce a translation request", async (t) => {
  const app = mount(t);
  for (const text of ["<think>raw</think>", '{"tool_calls":[{}]}', "a".repeat(16000)]) {
    app.render(text);
    await app.active.prepare();
    await setImmediate();
  }
  assert.equal(app.calls.length, 0);
  app.render();
  app.respond(() => selection(null));
  await app.active.prepare();
  await setImmediate();
  assert.equal(app.active.step.phase, "idle");
  assert.deepEqual(app.calls.map(item => item.path), [lookupPath]);
  assert.deepEqual(app.changes, []);
});

test("missing or inaccessible translation bindings never fall back to an available chat model", async (t) => {
  const app = mount(t);
  for (const unavailable of [selection(null), new Response(null, { status: 403 }), new Response(null, { status: 503 })]) {
    app.respond(path => path === lookupPath ? unavailable : Response.json({
      code: 0, message: "ok", requestId: "test",
      data: { list: [{ ...primary, isDefault: false }, { ...other, isDefault: true }] },
    }));
    await app.active.prepare();
    await setImmediate();
    const step = app.active.step;
    assert(step.phase === "idle" && step.error?.includes("翻译模型"));
    await app.active.confirm();
  }
  assert.deepEqual(app.calls.map(item => item.path), [lookupPath, lookupPath, lookupPath]);
  assert.deepEqual(app.changes, []);
});

test("a changed platform binding requires a new lookup and confirmation after server rejection", async (t) => {
  const app = mount(t);
  await app.active.prepare();
  await setImmediate();
  const first = app.active;
  assert(first.step.phase === "confirm" && first.step.model.id === primary.id);
  app.respond(() => new Response(null, { status: 403 }));
  await first.confirm();
  await setImmediate();
  const failed = app.active.step;
  assert(failed.phase === "idle" && failed.error?.includes("请重新确认"));
  assert.deepEqual(app.changes, []);
  assert.equal(app.calls.length, 2);
  app.respond(path => path === lookupPath ? selection(other) : answer());
  await app.active.prepare();
  await setImmediate();
  const next = app.active;
  assert(next.step.phase === "confirm");
  assert.deepEqual(next.step.model, other);
  await first.confirm();
  assert.equal(app.calls.length, 3);
  await next.confirm();
  await setImmediate();
  const sent = app.calls.filter(c => c.init.method === "POST").map(c => JSON.parse(String(c.init.body)));
  assert.deepEqual(sent.map(body => [body.modelId, body.purpose]), [
    [primary.id, "translation"], [other.id, "translation"],
  ]);
  assert.notEqual(sent[0].clientMessageId, sent[1].clientMessageId);
  assert.deepEqual(app.changes, [original]);
});

test("a dismissed or outdated confirmation cannot send a cached summary", async (t) => {
  const app = mount(t);
  await app.active.prepare();
  await setImmediate();
  const old = app.active;
  flushSync(() => old.cancel());
  await old.confirm();
  await app.active.prepare();
  await setImmediate();
  const second = app.active;
  app.render("different text");
  await second.confirm();
  assert.equal(app.active.step.phase, "idle");
  assert.deepEqual(app.calls.map(item => item.init.method), ["GET", "GET"]);
});

for (const invalidate of ["cancel", "text", "session", "unmount"] as const) {
  test("discards the late response after " + invalidate, async (t) => {
    const app = mount(t);
    await app.active.prepare();
    await setImmediate();
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    app.respond(() => pending);
    const request = app.active.confirm();
    await setImmediate();
    assert.equal(app.active.step.phase, "sending");
    if (invalidate === "cancel") flushSync(() => app.active.cancel());
    if (invalidate === "text") app.render("next");
    if (invalidate === "session") app.changeSession();
    if (invalidate === "unmount") app.unmount();
    assert.equal(app.calls[1].init.signal?.aborted, true);
    release(answer());
    await request;
    assert.equal(app.calls.length, 2);
    assert.deepEqual(app.changes, []);
  });
}

test("does not publish partial, malformed or failed output, or automatically replay it", async (t) => {
  const app = mount(t);
  for (const bad of [answer(original, false), answer("<think>raw</think>"), new Response(null, { status: 401 })]) {
    app.respond(() => selection());
    await app.active.prepare();
    await setImmediate();
    app.respond(() => bad);
    await app.active.confirm();
    await setImmediate();
    const step = app.active.step;
    assert(step.phase === "idle" && step.error?.includes("保留原文"));
  }
  assert.equal(app.calls.filter(call => call.init.method === "POST").length, 3);
  assert.deepEqual(app.changes, []);
});
