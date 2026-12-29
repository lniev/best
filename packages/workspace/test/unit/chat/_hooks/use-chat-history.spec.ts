import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { useChatHistory } from "../../../../src/chat/_hooks/use-chat-history";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";

const id = crypto.randomUUID();
const other = crypto.randomUUID();
const now = new Date().toISOString();
const conversation = {
  id,
  modelId: crypto.randomUUID(),
  createdAt: now,
  updatedAt: now,
  title: "已落库的首问",
  pinnedAt: null,
};
const answer = {
  id: crypto.randomUUID(),
  conversationId: id,
  role: "assistant",
  status: "stopped",
  content: "",
  clientMessageId: crypto.randomUUID(),
  parentId: crypto.randomUUID(),
  createdAt: now,
  updatedAt: now,
};

function mountHistory(
  t: TestContext,
  options: { paged?: boolean; holdFirst?: boolean } = {},
) {
  // A null-rendering component only needs an event target and owner document.
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: new URL("https://web.test"),
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: window,
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
  });
  const root = createRoot(container as unknown as Element);
  const { auth, query } = createWorkspaceClients();
  const services = createWorkspaceApi(auth);
  t.after(async () => {
    root.unmount();
    query.clear();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });
  let accepted = false;
  let listReads = 0;
  let release: (() => void) | undefined;
  let firstSignal: AbortSignal | null | undefined;
  const methods: string[] = [];
  t.mock.method(auth, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    methods.push(init.method ?? "GET");
    const sidebar = path.endsWith("/conversations");
    if (sidebar) listReads++;
    const list = sidebar
      ? accepted
        ? [conversation]
        : []
      : accepted && path.includes(id)
        ? [answer]
        : [];
    if (sidebar && listReads === 1 && options.holdFirst) {
      firstSignal = init.signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return Response.json({
      code: 0,
      message: "ok",
      requestId: "rid",
      data:
        sidebar || path.endsWith("/messages")
          ? { list, nextCursor: sidebar && options.paged ? "more" : null }
          : {
              ...conversation,
              id: path.split("/").at(-1),
              title:
                accepted && path.includes(id) ? conversation.title : "新对话",
            },
    });
  });

  let history: ReturnType<typeof useChatHistory>;
  function Capture({
    route,
    sending,
    assistantId,
  }: {
    route: string;
    sending: boolean;
    assistantId?: string;
  }) {
    history = useChatHistory(1, route, sending, assistantId);
    return null;
  }
  function render(route: string, sending = false, assistantId?: string) {
    flushSync(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: query },
          createElement(WorkspaceApiContext.Provider, { value: services }, createElement(Capture, { route, sending, assistantId })),
        ),
      ),
    );
  }
  async function settled() {
    // A refetch can finish before React receives the list notification.
    // Once the mock admits the first turn, wait for that render as well.
    do {
      await delay(5, undefined, { signal: t.signal });
    } while (
      query.isFetching() ||
      history.list.isFetching ||
      history.thread.isFetching ||
      (accepted && !history.conversations.length)
    );
    assert.deepEqual(new Set(methods), new Set(["GET"]));
    return history;
  }
  return {
    render,
    settled,
    accept: () => {
      accepted = true;
    },
    listReads: () => listReads,
    firstSignal: () => firstSignal,
    release: () => release?.(),
  };
}

test(
  "leaving before any stream frame refreshes the list after admission",
  { timeout: 2500 },
  async (t) => {
    const page = mountHistory(t);
    page.render(id, true);
    assert.deepEqual((await page.settled()).conversations, []);
    const baseline = page.listReads();
    page.accept();
    page.render(other);
    assert.deepEqual((await page.settled()).conversations, [conversation]);
    page.render(id);
    const back = await page.settled();
    assert.deepEqual(back.messages, [answer]);
    assert.deepEqual(back.conversations, [conversation]);
    assert.equal(back.currentTitle, conversation.title);
    assert.equal(page.listReads(), baseline + 1);
  },
);

test(
  "persisted history on return repairs a list read before the first turn committed",
  { timeout: 2500 },
  async (t) => {
    const page = mountHistory(t, { paged: true });
    page.render(id, true);
    await page.settled();
    page.render(other);
    assert.deepEqual((await page.settled()).conversations, []);
    page.accept();
    page.render(id);
    const back = await page.settled();
    assert.deepEqual(back.messages, [answer]);
    assert.deepEqual(back.conversations, [conversation]);
    assert.equal(back.currentTitle, conversation.title);
    assert.equal(page.listReads(), 3);
  },
);

test(
  "a pending first turn becomes listed without any stream event or navigation",
  { timeout: 3000 },
  async (t) => {
    const page = mountHistory(t);
    page.render(id, true);
    assert.deepEqual((await page.settled()).conversations, []);
    const baseline = page.listReads();
    page.accept();
    while (page.listReads() === baseline) {
      await delay(10, undefined, { signal: t.signal });
    }
    const current = await page.settled();
    assert.deepEqual(current.messages, []);
    assert.deepEqual(current.conversations, [conversation]);
    assert.equal(current.currentTitle, conversation.title);
  },
);

test(
  "first stream frame supersedes a first-page read started before admission",
  { timeout: 2500 },
  async (t) => {
    const page = mountHistory(t, { holdFirst: true });
    page.render(id, true);
    while (!page.firstSignal()) await delay(5, undefined, { signal: t.signal });
    page.accept();
    page.render(id, true, answer.id);
    page.release();
    const history = await page.settled();
    assert.ok(page.firstSignal()?.aborted);
    assert.deepEqual(history.conversations, [conversation]);
    assert.equal(history.currentTitle, conversation.title);
  },
);
