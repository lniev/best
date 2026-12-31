import { calendar, id as freshId } from "../_lib/chat-plugins.fixture";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SessionError } from "@best/auth-client";
import type { ChatMessage, CloudProjectRequest, Conversation } from "@best/contracts";
import type { ProjectFileAccess } from "../../../../src/session";
import { QueryClientProvider } from "@tanstack/react-query";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { createMcpApi } from "../../../../src/_lib/mcp-api";
import { useWorkspace } from "../../../../src/_hooks/use-workspace";
import {
  ProjectFilePreferences,
  useProjectFilePreference,
} from "../../../../src/chat/_hooks/use-project-file-preference";
import { useSkillPicker } from "../../../../src/chat/_hooks/use-skill-picker";
import { conversationKeys } from "../../../../src/chat/_lib/conversation-cache";
import {
  LIBRARY_REMOVED,
  markLibraryAttachment,
} from "../../../../src/chat/_lib/library-attachments";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";

const now = new Date().toISOString();
const primary = { id: crypto.randomUUID(), name: "通用", isDefault: true };
const alternate = { id: crypto.randomUUID(), name: "编程", isDefault: false };
const manual = { id: crypto.randomUUID(), name: "校对", version: 3 };
const summary = {
  ...manual,
  slug: "check",
  description: "检查格式",
  enabled: true,
  autoTrigger: false,
};
function row(title: string): Conversation {
  return {
    id: crypto.randomUUID(),
    modelId: primary.id,
    createdAt: now,
    updatedAt: now,
    title,
    pinnedAt: null,
  };
}
const current = row("人工改名");
const other = { ...row("另一条"), modelId: alternate.id };
const answer = {
  id: crypto.randomUUID(),
  conversationId: current.id,
  role: "assistant",
  status: "stopped",
  content: "先前的回答",
  clientMessageId: crypto.randomUUID(),
  parentId: crypto.randomUUID(),
  createdAt: now,
  updatedAt: now,
};
const ok = (data: unknown) =>
  Response.json({ code: 0, message: "ok", requestId: "rid", data });
const page = (list: Conversation[], nextCursor: string | null = null) =>
  ok({ list, nextCursor });
const fail = (status: number) =>
  Response.json({ message: "secret" }, { status });

function mount(
  t: TestContext,
  respond: (
    url: URL,
    init: RequestInit,
  ) => Response | Promise<Response> | undefined,
  initialId: string | null = current.id,
  directory?: AbortSignal,
) {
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
  const mcp = directory
    ? createMcpApi(services.api, directory, () => {}).chat(directory)
    : undefined;
  t.after(async () => {
    root.unmount();
    query.clear();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });

  let user = { id: 1, username: "one" };
  let snapshot = { status: "authenticated" as const, user };
  t.mock.method(auth, "getSnapshot", () => snapshot);
  const calls: { url: URL; init: RequestInit }[] = [];
  t.mock.method(auth, "fetch", async (target: string, init: RequestInit) => {
    const url = new URL(target);
    calls.push({ url, init });
    const result = respond(url, init);
    if (result) return result;
    if (init.method !== "GET") return fail(500);
    if (url.pathname.endsWith("/models"))
      return ok({ list: [alternate, primary] });
    if (url.pathname.endsWith("/conversations")) return page([current, other]);
    if (url.pathname.endsWith("/messages"))
      return ok({
        list: url.pathname.includes(current.id) ? [answer] : [],
        nextCursor: null,
      });
    return ok(url.pathname.includes(current.id) ? current : other);
  });

  const paths: string[] = [];
  const router = {
    replace(path: string) {
      paths.push("replace " + path);
    },
    push(path: string) {
      paths.push("push " + path);
    },
  };
  let workspace: ReturnType<typeof useWorkspace>;
  let projectFiles: ProjectFileAccess | undefined;
  let peer: ReturnType<typeof useProjectFilePreference>;
  let picker: ReturnType<typeof useSkillPicker>;
  const form = { current: null };
  const input = { current: null };
  function Account({ routeId }: { routeId: string | null }) {
    const preferences = useState(() => new Set<string>());
    return createElement(
      ProjectFilePreferences.Provider,
      { value: preferences },
      createElement(Capture, { routeId }),
    );
  }
  function Capture({ routeId }: { routeId: string | null }) {
    peer = useProjectFilePreference(routeId, "new");
    workspace = useWorkspace({ user, routeId, router, mcp, projectFiles });
    picker = useSkillPicker({
      ...workspace.chat,
      form,
      input,
      available: true,
    });
    return null;
  }
  function render(routeId: string | null) {
    flushSync(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: query },
          createElement(
            WorkspaceApiContext.Provider,
            { value: services },
            createElement(Account, { key: user.id, routeId }),
          ),
        ),
      ),
    );
  }
  render(initialId);
  return {
    get peer() {
      return peer;
    },
    get picker() {
      return picker;
    },
    get view() {
      return workspace.chat;
    },
    get workspace() {
      return workspace;
    },
    auth,
    api: services.api,
    paths,
    query,
    calls,
    render,
    project(access: ProjectFileAccess | undefined, routeId = initialId) {
      projectFiles = access;
      render(routeId);
    },
    switchUser() {
      user = { id: 2, username: "two" };
      snapshot = { status: "authenticated", user };
      query.clear();
      render(null);
    },
    search(value: string) {
      flushSync(() => workspace.chat.onSearchChange(value));
    },
    async wait(done: () => boolean = () => true) {
      do {
        await delay(5, undefined, { signal: t.signal });
      } while (
        query.isFetching() ||
        workspace.chat.loadingConversations ||
        workspace.chat.loadingMessages ||
        !done()
      );
    },
  };
}

function selectedModel(app: ReturnType<typeof mount>) {
  const control = app.view.model;
  return control?.kind === "select" ? control.selected : undefined;
}

function streamingChat(
  t: TestContext,
  initialId: string | null = current.id,
  efforts = false,
) {
  const history: unknown[] = [];
  const turns: {
    id: string;
    body: {
      content: string;
      clientMessageId: string;
      modelId: string;
      reasoningEffort?: string;
      computerDeviceId?: string;
    };
    stream: ReadableStreamDefaultController<UIMessageChunk>;
  }[] = [];
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let revoked = false;
  const app = mount(
    t,
    (url, init) => {
      if (init.method === "POST" && url.pathname.endsWith("/conversations"))
        return ok(current);
      if (revoked && url.pathname.endsWith("/models"))
        return ok({ list: [alternate] });
      if (efforts && url.pathname.endsWith("/models"))
        return ok({
          list: [
            { ...primary, reasoningEfforts: ["none", "low", "high", "max"] },
            alternate,
          ],
        });
      if (!url.pathname.endsWith("/messages")) return;
      if (init.method === "GET")
        return pending
          ? pending.promise.then(() => ok({ list: history, nextCursor: null }))
          : ok({ list: history, nextCursor: null });
      const body = JSON.parse(String(init.body));
      const id = crypto.randomUUID();
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(stream) {
            turns.push({ id, body, stream });
            stream.enqueue({ type: "start", messageId: id });
            stream.enqueue({ type: "text-start", id });
            stream.enqueue({ type: "text-delta", id, delta: "答复" });
            init.signal?.addEventListener("abort", () =>
              stream.error(init.signal?.reason),
            );
          },
        }),
      });
    },
    initialId,
  );
  function finish(
    index: number,
    proof: "tail" | "none" | "mismatch" | "error" = "tail",
    generatedFiles?: ChatMessage["generatedFiles"],
  ) {
    const { id, body, stream } = turns[index];
    if (proof === "error") {
      stream.enqueue({ type: "error", errorText: "failed" });
      stream.close();
      return;
    }
    if (proof !== "none")
      history.push({
        ...answer,
        id: proof === "tail" ? id : crypto.randomUUID(),
        clientMessageId: body.clientMessageId,
        modelId: body.modelId,
        status: "completed",
        content: "答复",
        ...(generatedFiles && { generatedFiles }),
      });
    stream.enqueue({ type: "text-end", id });
    stream.enqueue({
      type: "data-usage",
      data: { input: 30, output: 4, total: 34 },
    });
    stream.enqueue({ type: "finish", finishReason: "stop" });
    stream.close();
  }
  function enqueue(content: string) {
    flushSync(() => app.view.onDraftChange(content));
    assert(app.view.queue?.canEnqueue);
    const { enqueue } = app.view.queue!;
    flushSync(() => {
      enqueue();
      enqueue();
    });
  }
  async function begin() {
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("first"));
    app.view.onSend();
    await app.wait(() => !!turns.length && !!app.view.queue);
  }
  return {
    app,
    turns,
    begin,
    enqueue,
    finish,
    hold() {
      pending = Promise.withResolvers<void>();
    },
    release() {
      pending?.resolve();
      pending = undefined;
    },
    revoke() {
      revoked = true;
      app.view.onReloadModels();
    },
  };
}

test("coalesces a fast cloud stream and publishes the last delta with the terminal snapshot", {
  timeout: 6000,
}, async (t) => {
  const { app, begin, finish, turns } = streamingChat(t);
  await begin();
  const latest = () => app.view.messages.at(-1)?.content ?? "";
  await app.wait(() => latest() === "答复");
  const { stream, id } = turns[0];
  const started = performance.now();
  const observed = new Set<string>();
  let full = "答复";
  for (let index = 1; index <= 300; index++) {
    const delta = index % 2 ? "中" : "🌙";
    stream.enqueue({ type: "text-delta", id, delta });
    full += delta;
    const until = started + (index * 1000) / 300;
    await delay(Math.max(0, until - performance.now()), undefined, { signal: t.signal });
    const painted = latest();
    assert(full.startsWith(painted));
    observed.add(painted);
  }
  const ms = performance.now() - started;
  t.diagnostic(`300 SSE deltas in ${Math.round(ms)} ms, ${observed.size} visible prefixes`);
  assert(observed.size > 1 && observed.size <= ms / 10 + 4);
  stream.enqueue({ type: "text-delta", id, delta: "末尾" });
  // No stored answer can supply the final text if the stream drops it.
  finish(0, "none");
  await app.wait(() => !app.view.sending);
  assert.equal(latest(), full + "末尾");
  assert.equal(app.view.messages.at(-1)?.status, "completed");
  assert.equal(turns.length, 1);
});

for (const end of ["error", "stop"] as const) {
  test("the cloud stream keeps the buffered tail on " + end, { timeout: 4000 }, async (t) => {
    const { app, begin, finish, turns } = streamingChat(t);
    await begin();
    await app.wait(() => app.view.messages.at(-1)?.content === "答复");
    const { stream, id } = turns[0];
    for (const delta of ["甲", "乙", "丙"]) stream.enqueue({ type: "text-delta", id, delta });
    // Let the SDK apply the deltas without waiting for a throttled render.
    await setImmediate();
    if (end === "error") finish(0, "error");
    else app.view.onStop();
    await app.wait(() => !app.view.sending);
    assert.equal(app.view.messages.at(-1)?.content, "答复甲乙丙");
    assert.equal(app.view.messages.at(-1)?.status, end === "stop" ? "stopped" : "failed");
    app.switchUser();
    await delay(32);
    assert.deepEqual(app.view.messages, []);
    assert.equal(turns.length, 1);
  });
}

test("cloud reasoning effort follows a queued model and resets on model change", async (t) => {
  const { app, begin, enqueue, finish, turns } = streamingChat(t, current.id, true);
  const effortControl = () => {
    const control = app.view.model;
    assert(control?.kind === "select");
    return control;
  };
  await app.wait(() => !app.view.sendDisabled);
  flushSync(() => effortControl().onReasoningEffort?.("high"));
  await begin();
  assert.equal(turns[0].body.reasoningEffort, "high");
  flushSync(() => effortControl().onReasoningEffort?.("low"));
  enqueue("low effort");
  flushSync(() => app.view.onSelectModel(alternate.id));
  assert.equal(effortControl().onReasoningEffort, undefined);
  finish(0);
  await app.wait(() => turns.length === 2);
  assert.equal(turns[1].body.reasoningEffort, "low");
  assert.equal(turns[1].body.modelId, primary.id);
  finish(1);
  await app.wait(() => !app.view.sending);
});

test("project sharing preferences are separate for drafts and shared only for the same saved chat", async (t) => {
  const app = mount(t, () => undefined, null);
  app.project({ projectId: crypto.randomUUID(), name: "资料", async request() {} });
  await app.wait(() => !app.view.sendDisabled);
  assert.equal(app.view.draftSlot, "new");
  flushSync(() => app.peer.toggle());
  assert.equal(app.peer.enabled, false);
  assert.equal(app.view.projectFiles?.enabled, true);
  flushSync(() => app.peer.promote(current.id));
  app.render(current.id);
  await app.wait();
  assert.equal(app.view.projectFiles?.enabled, false);
  app.switchUser();
  app.render(current.id);
  await app.wait();
  assert.equal(app.view.projectFiles?.enabled, true);
});

test(
  "a project draft opens read access for the saved id before posting and closes at stream end",
  { timeout: 4000 },
  async (t) => {
    const { app, turns, finish } = streamingChat(t, null);
    const events: CloudProjectRequest[] = [];
    const connected = Promise.withResolvers<void>();
    const project = {
      projectId: crypto.randomUUID(),
      name: "资料",
      scope: app.view.draftSlot,
      async request(input: CloudProjectRequest) {
        events.push(input);
        if (input.op === "open") await connected.promise;
      },
    };
    app.project(project);
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(app.view.projectFiles?.enabled, true);
    flushSync(() => app.view.onDraftChange("找出计划"));
    app.view.onSend();
    await app.wait(() => events.length > 0);
    assert.equal(turns.length, 0);
    const deviceId = events[0].deviceId;
    assert.deepEqual(events, [
      { op: "open", userId: 1, conversationId: current.id, projectId: project.projectId, deviceId },
    ]);
    connected.resolve();
    await app.wait(() => turns.length === 1);
    assert.deepEqual(turns[0].body, {
      content: "找出计划",
      clientMessageId: turns[0].body.clientMessageId,
      modelId: primary.id,
      computerDeviceId: deviceId,
    });
    assert.equal(app.view.queue, undefined);
    assert.equal(app.view.turnControl, undefined);
    app.project({ ...project, scope: current.id }, current.id);
    assert.equal(events.length, 1);
    finish(0);
    await app.wait(() => !app.view.sending);
    assert.deepEqual(events.slice(1), [{ op: "close", deviceId }]);
  },
);

test("moving a project during a live answer stops the shared stream and closes once", { timeout: 4000 }, async (t) => {
  const { app, turns } = streamingChat(t);
  const events: CloudProjectRequest[] = [];
  const project = {
    projectId: crypto.randomUUID(),
    name: "资料",
    async request(input: CloudProjectRequest) { events.push(input); },
  };
  app.project(project);
  await app.wait(() => !app.view.sendDisabled);
  flushSync(() => app.view.onDraftChange("读取计划"));
  app.view.onSend();
  await app.wait(() => turns.length === 1 && app.view.canStop);
  app.project({ ...project, projectId: crypto.randomUUID() });
  await app.wait(() => !app.view.sending);
  assert.deepEqual(events.slice(1), [{ op: "close", deviceId: events[0].deviceId }]);
  assert.equal(turns.length, 1);
});

test("a project assigned mid-queue cannot grant access to a deferred message", { timeout: 4000 }, async (t) => {
  const { app, begin, enqueue, finish, turns } = streamingChat(t);
  const events: CloudProjectRequest[] = [];
  await begin();
  enqueue("继续");
  app.project({
    projectId: crypto.randomUUID(),
    name: "资料",
    async request(input) { events.push(input); },
  });
  finish(0);
  await app.wait(() => turns.length === 2);
  finish(1);
  await app.wait(() => !app.view.sending);
  assert.equal(turns[1].body.computerDeviceId, undefined);
  assert.deepEqual(events, []);
});

for (const action of ["stop", "switch", "revoke", "logout", "disable"]) {
  test(`a late project connection after ${action} is closed without posting`, { timeout: 4000 }, async (t) => {
    const { app, turns } = streamingChat(t);
    const events: CloudProjectRequest[] = [];
    const connected = Promise.withResolvers<void>();
    const project = {
      projectId: crypto.randomUUID(),
      name: "资料",
      async request(input: CloudProjectRequest) {
        events.push(input);
        if (input.op === "open") await connected.promise;
      },
    };
    app.project(project);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("查看计划"));
    app.view.onSend();
    await app.wait(() => events.length > 0 && app.view.canStop);
    if (action === "stop") app.view.onStop();
    if (action === "switch") app.project({ ...project, projectId: crypto.randomUUID() });
    if (action === "revoke") app.project(undefined);
    if (action === "logout") app.switchUser();
    if (action === "disable") app.view.projectFiles!.toggle();
    await app.wait(() => !app.view.sending);
    const close = { op: "close", deviceId: events[0].deviceId };
    assert.deepEqual(events.slice(1), [close]);
    connected.resolve();
    await setImmediate();
    assert.deepEqual(events.slice(1), [close, close]);
    assert.equal(turns.length, 0);
    if (action !== "logout") assert.equal(app.view.draft, "查看计划");
  });
}

test("failed project connection retains the draft and opting out survives creation", { timeout: 4000 }, async (t) => {
  const { app, turns, finish } = streamingChat(t, null);
  const events: CloudProjectRequest[] = [];
  const project = {
    projectId: crypto.randomUUID(),
    name: "资料",
    async request(input: CloudProjectRequest) {
      events.push(input);
      if (input.op === "open") throw new Error("private path");
    },
  };
  app.project(project);
  await app.wait(() => !app.view.sendDisabled);
  flushSync(() => app.view.onDraftChange("查看计划"));
  app.view.onSend();
  await app.wait(() => !!app.view.error);
  assert.match(app.view.error!, /无法连接项目文件/);
  assert.doesNotMatch(app.view.error!, /private path/);
  assert.equal(app.view.draft, "查看计划");
  assert.equal(turns.length, 0);
  assert.equal(app.view.createdChat, undefined);
  flushSync(() => app.view.projectFiles!.toggle());
  app.view.onSend();
  await app.wait(() => turns.length === 1);
  assert.equal("computerDeviceId" in turns[0].body, false);
  assert.deepEqual(events.map((event) => event.op), ["open", "close"]);
  app.render(current.id);
  finish(0);
  await app.wait(() => !app.view.sending);
  assert.equal(app.view.projectFiles?.enabled, false);
  assert.equal(app.peer.enabled, false);
  app.render(other.id);
  await app.wait();
  assert.equal(app.view.projectFiles?.enabled, true);
  app.render(current.id);
  await app.wait();
  assert.equal(app.view.projectFiles?.enabled, false);
});

test("retrying an existing answer never opens a project connection", { timeout: 4000 }, async (t) => {
  const app = mount(t, (_url, init) => init.method === "POST" ? fail(403) : undefined);
  const events: CloudProjectRequest[] = [];
  app.project({
    projectId: crypto.randomUUID(),
    name: "资料",
    async request(input) { events.push(input); },
  });
  await app.wait(() => app.view.retryableId === answer.id);
  app.view.onRetry(answer.id);
  await app.wait(() => app.calls.some(({ init }) => init.method === "POST") && !app.view.sending);
  const post = app.calls.find(({ init }) => init.method === "POST")!;
  const body = JSON.parse(String(post.init.body));
  assert.deepEqual(body, { clientMessageId: body.clientMessageId, retryOf: answer.id });
  assert.deepEqual(events, []);
});

for (const choice of ["computer", "browser", "skill", "stale"]) {
  test(`project access does not override a ${choice} selection`, { timeout: 4000 }, async (t) => {
    const { app, turns, finish } = streamingChat(t);
    const events: CloudProjectRequest[] = [];
    app.project({
      projectId: crypto.randomUUID(),
      name: "资料",
      scope: choice === "stale" ? other.id : current.id,
      async request(input) { events.push(input); },
    });
    await app.wait(() => !app.view.sendDisabled);
    const deviceId = crypto.randomUUID();
    flushSync(() => {
      if (choice === "computer" || choice === "browser")
        app.view.computer!.choose({ id: deviceId, name: "Mac", kind: choice === "browser" ? "browser" : undefined });
      if (choice === "skill") app.view.onSkillChange(manual);
      app.view.onDraftChange("查询");
    });
    app.view.onSend();
    await app.wait(() => turns.length > 0);
    assert.deepEqual(events, []);
    assert.equal(
      turns[0].body.computerDeviceId,
      choice === "computer" || choice === "browser" ? deviceId : undefined,
    );
    finish(0);
    await app.wait(() => !app.view.sending);
  });
}

test(
  "only a new cloud conversation promotes its own draft slot, never an opened chat",
  { timeout: 4000 },
  async (t) => {
    const { app, begin, finish } = streamingChat(t, null);
    await app.wait(() => !app.view.sendDisabled);
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    flushSync(() => app.view.openDraft(first));
    flushSync(() => app.view.openSavedChat(other.id));
    app.render(other.id);
    await app.wait();
    assert.equal(app.view.draftSlot, first);
    assert.equal(app.view.createdChat, undefined);

    flushSync(() => app.view.openDraft(second));
    app.render(null);
    await begin();
    const created = app.view.createdChat;
    assert.deepEqual(created, { slot: second, id: current.id });
    app.render(current.id);
    finish(0);
    await app.wait(() => !app.view.sending);
    flushSync(() => app.view.openDraft(first));
    app.render(null);
    flushSync(() => app.view.openSavedChat(other.id));
    app.render(other.id);
    await app.wait();
    assert.equal(app.view.createdChat, created);
    app.switchUser();
    assert.equal(app.view.createdChat, undefined);
  },
);

test(
  "cloud queue waits for first-turn URL promotion; new chats have fresh drafts",
  { timeout: 4000 },
  async (t) => {
    const { app, begin, enqueue, finish, turns } = streamingChat(t, null);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onDraftChange("/clear");
      app.view.onAttachmentsChange!([
        { kind: "text", name: "before.md", text: "before" },
      ]);
    });
    flushSync(() => app.view.onNew());
    assert.equal(app.view.draft, "");
    assert.deepEqual(app.view.attachments, []);
    await begin();
    enqueue("after promotion");
    finish(0);
    await app.wait(() => !app.view.sending);
    assert.equal(turns.length, 1);
    app.render(current.id);
    await app.wait(() => turns.length === 2);
    assert.equal(turns[1].body.content, "after promotion");
    finish(1);
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(
      app.calls.filter(
        (c) =>
          c.init.method === "POST" && c.url.pathname.endsWith("/conversations"),
      ).length,
      1,
    );
  },
);

test(
  "cloud queue never carries a selected skill or its attachments",
  { timeout: 4000 },
  async (t) => {
    const { app, finish, turns } = streamingChat(t);
    await app.wait(() => !app.view.sendDisabled);
    const attachment = {
      kind: "text" as const,
      name: "source.md",
      text: "sample",
    };
    flushSync(() => {
      app.view.onDraftChange("with skill");
      app.view.onSkillChange(manual);
      app.view.onAttachmentsChange!([attachment]);
    });
    app.view.onSend();
    await app.wait(() => turns.length === 1);
    assert.equal(app.view.queue, undefined);
    assert.deepEqual(turns[0].body, {
      clientMessageId: turns[0].body.clientMessageId,
      modelId: primary.id,
      content: "with skill",
      attachments: [attachment],
      skillId: manual.id,
      skillVersion: manual.version,
    });
    finish(0);
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(app.view.attachments, []);
  },
);

test(
  "a queued follow-up survives switching to resources and back",
  { timeout: 5000 },
  async (t) => {
    const { app, begin, enqueue, finish, turns } = streamingChat(t);
    await begin();
    enqueue("resource follow-up");
    flushSync(() => app.workspace.selectView("resources"));
    assert.equal(app.workspace.view, "resources");
    assert.equal(app.workspace.lastChat, "chat");
    assert.equal(app.view.queue?.items.length, 1);
    flushSync(() => app.workspace.selectView(app.workspace.lastChat));
    finish(0);
    await app.wait(() => turns.length === 2);
    assert.equal(turns[1].body.content, "resource follow-up");
    finish(1);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.workspace.selectView("localAgent"));
    flushSync(() => app.workspace.selectView("resources"));
    assert.equal(app.workspace.lastChat, "localAgent");
  },
);

test(
  "each queued question retains the model chosen while the prior reply was streaming",
  { timeout: 5000 },
  async (t) => {
    const { app, begin, enqueue, finish, turns } = streamingChat(t);
    await begin();
    assert.equal(turns[0].body.modelId, primary.id);
    flushSync(() => app.view.onSelectModel(alternate.id));
    assert.deepEqual(selectedModel(app), alternate);
    assert.equal(app.view.messages.at(-1)?.modelId, primary.id);
    enqueue("on alternate");
    flushSync(() => app.view.onSelectModel(primary.id));
    enqueue("back to primary");
    assert.deepEqual(
      app.view.queue?.items.map((item) => item.model.id),
      [alternate.id, primary.id],
    );
    assert.equal(app.view.sending, true);
    finish(0);
    await app.wait(() => turns.length === 2);
    assert.equal(turns[1].body.modelId, alternate.id);
    assert.equal(app.view.messages.at(-1)?.modelId, alternate.id);
    assert.deepEqual(selectedModel(app), primary);
    finish(1);
    await app.wait(() => turns.length === 3);
    assert.equal(turns[2].body.modelId, primary.id);
    finish(2);
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(
      app.view.messages.map((item) => item.modelId),
      [primary.id, alternate.id, primary.id],
    );
    assert.deepEqual(app.paths, []);
    assert.ok(
      app.calls
        .filter((c) => c.init.method === "POST")
        .every((c) => c.url.pathname.endsWith("/" + current.id + "/messages")),
    );
  },
);

test(
  "switching an existing conversation preserves drafts, rejects stale send and restores the new model on reopen",
  { timeout: 4000 },
  async (t) => {
    const switched = { ...current, modelId: alternate.id };
    const replies = [{ ...answer, modelId: primary.id, status: "completed" }];
    const posted: string[] = [];
    const app = mount(t, (url, init) => {
      if (url.pathname.endsWith("/conversations"))
        return page([posted.length ? switched : current, other]);
      if (!url.pathname.endsWith("/" + current.id + "/messages")) return;
      if (init.method === "GET") return ok({ list: replies, nextCursor: null });
      const body = JSON.parse(String(init.body));
      posted.push(body.modelId);
      const id = crypto.randomUUID();
      replies.push({
        ...answer,
        id,
        clientMessageId: body.clientMessageId,
        status: "completed",
        modelId: body.modelId,
      });
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(s) {
            s.enqueue({ type: "start", messageId: id });
            s.enqueue({ type: "text-start", id });
            s.enqueue({ type: "text-delta", id, delta: "new" });
            s.enqueue({ type: "text-end", id });
            s.enqueue({ type: "finish", finishReason: "stop" });
            s.close();
          },
        }),
      });
    });
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("keep this draft"));
    const stale = app.view;
    flushSync(() => app.view.onSelectModel(alternate.id));
    stale.onSend();
    assert.equal(app.view.draft, "keep this draft");
    assert.deepEqual(posted, []);
    assert.deepEqual(selectedModel(app), alternate);
    app.view.onSend();
    app.view.onSend();
    await app.wait(() => posted.length === 1 && !app.view.sendDisabled);
    assert.deepEqual(posted, [alternate.id]);
    assert.equal(app.view.conversationId, current.id);
    app.render(other.id);
    await app.wait();
    app.render(current.id);
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(selectedModel(app), alternate);
    assert.deepEqual(
      app.view.messages.map((item) => item.modelId),
      [primary.id, alternate.id],
    );
  },
);

test(
  "a disabled previous model requires an explicit replacement and cannot be retried under it",
  { timeout: 4000 },
  async (t) => {
    const available = { ...alternate, isDefault: true };
    let sent: Record<string, unknown> | undefined;
    const app = mount(t, (url, init) => {
      if (url.pathname.endsWith("/models")) return ok({ list: [available] });
      if (init.method === "POST") {
        sent = JSON.parse(String(init.body));
        return fail(409);
      }
    });
    await app.wait(() => app.view.model?.kind === "select");
    assert.equal(selectedModel(app), undefined);
    assert.ok(app.view.sendDisabled);
    flushSync(() => app.view.onSelectModel(crypto.randomUUID()));
    assert.equal(selectedModel(app), undefined);
    flushSync(() => app.view.onSelectModel(alternate.id));
    assert.equal(app.view.sendDisabled, false);
    assert.equal(app.view.retryableId, null);
    flushSync(() => app.view.onDraftChange("continue"));
    app.view.onSend();
    await app.wait(() => !!sent && !app.view.sending);
    assert.equal(sent?.modelId, alternate.id);
    assert.equal(app.view.conversationId, current.id);
    assert.equal(app.view.draft, "continue");
  },
);

test(
  "cloud queue sends only confirmed plain text in order after a matching history tail",
  { timeout: 5000 },
  async (t) => {
    const { app, turns, begin, enqueue, finish, hold, release } =
      streamingChat(t);
    await begin();
    enqueue("second");
    enqueue("drop");
    enqueue("third");
    const items = app.view.queue!.items;
    assert.equal(items.length, 3);
    flushSync(() => app.view.queue!.cancel(items[1].id));
    flushSync(() => app.view.onDraftChange("other draft"));
    hold();
    finish(0);
    await delay(80);
    assert.equal(turns.length, 1);
    release();
    await app.wait(() => turns.length === 2);
    assert.deepEqual(turns[1].body, {
      clientMessageId: items[0].id,
      modelId: primary.id,
      content: "second",
    });
    assert.equal(app.view.draft, "other draft");
    finish(1);
    await app.wait(() => turns.length === 3);
    assert.deepEqual(turns[2].body, {
      clientMessageId: items[2].id,
      modelId: primary.id,
      content: "third",
    });
    finish(2);
    await app.wait(() => !app.view.sendDisabled && !app.view.queue);
    assert.equal(app.view.draft, "other draft");
    const expectedUsage = { input: 30, output: 4, total: 34, scope: "turn" };
    assert.deepEqual(app.view.usage, expectedUsage);
    flushSync(() => app.view.onSelectModel(alternate.id));
    assert.equal(app.view.usage, undefined);
    flushSync(() => app.view.onSelectModel(primary.id));
    assert.deepEqual(app.view.usage, expectedUsage);
    app.render(other.id);
    assert.equal(app.view.usage, undefined);
  },
);

for (const reason of [
  "stop",
  "route",
  "view",
  "logout",
  "model",
  "none",
  "mismatch",
  "error",
] as const) {
  test(
    "cloud queue cannot resume after " + reason,
    { timeout: 4000 },
    async (t) => {
      const { app, begin, turns, enqueue, finish, revoke } = streamingChat(t);
      await begin();
      enqueue("must not send");
      const stale = app.view.queue!;
      if (reason === "stop") app.view.onStop();
      else if (reason === "route") app.render(other.id);
      else if (reason === "logout") app.switchUser();
      else if (reason === "model") {
        revoke();
        await app.wait(() => !app.view.queue);
        finish(0);
      } else if (reason === "view") {
        flushSync(() => app.workspace.selectView("localAgent"));
        finish(0);
      } else finish(0, reason);
      await app.wait(() => !app.view.queue && !app.view.sending);
      stale.enqueue();
      await delay(30);
      assert.equal(turns.length, 1);
    },
  );
}

test(
  "ordinary cloud attachments support handoff and keep raw bodies out of previews and queues",
  { timeout: 4000 },
  async (t) => {
    const { app, turns, finish } = streamingChat(t);
    await app.wait(() => !app.view.sendDisabled);
    const files = [
      { kind: "text" as const, name: "notes.md", text: "private source" },
      {
        kind: "image" as const,
        name: "photo.png",
        data: "data:image/png;base64,iVBORw0KGgo=",
      },
    ];
    flushSync(() => app.view.onAttachmentsChange!(files));
    app.view.onSend();
    await app.wait(() => turns.length === 1 && app.view.messages.length > 0);
    assert.deepEqual(turns[0].body, {
      clientMessageId: turns[0].body.clientMessageId,
      modelId: primary.id,
      content: "请结合附件内容回答。",
      attachments: files,
    });
    assert.equal(app.view.queue, undefined);
    assert.equal(app.view.turnControl?.action, "background");
    assert.deepEqual(app.view.attachments, []);
    assert.deepEqual(app.view.messages[0].attachmentNames, [
      "notes.md",
      "photo.png",
    ]);
    for (const source of [
      app.view.messages,
      app.query
        .getQueryCache()
        .getAll()
        .map((entry) => entry.state.data),
    ]) {
      assert(!JSON.stringify(source).includes("private source"));
      assert(!JSON.stringify(source).includes("iVBORw0KGgo"));
    }
    finish(0);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("second"));
    app.view.onSend();
    await app.wait(() => !!app.view.queue);
    flushSync(() => app.view.onAttachmentsChange!(files));
    assert.match(app.view.error ?? "", /仅支持文字/);
    assert.deepEqual(app.view.attachments, []);
    assert.deepEqual(turns[1].body, {
      content: "second",
      modelId: primary.id,
      clientMessageId: turns[1].body.clientMessageId,
    });
    finish(1);
    await app.wait(() => !app.view.sendDisabled);
  },
);

test(
  "a prior question with attachments cannot expose a retry action",
  { timeout: 3000 },
  async (t) => {
    const question = {
      ...answer,
      id: answer.parentId,
      role: "user",
      status: "completed",
      parentId: null,
      attachmentNames: ["selected.ts"],
    };
    const app = mount(t, (url) =>
      url.pathname.endsWith("/messages")
        ? ok({ list: [question, answer], nextCursor: null })
        : undefined,
    );
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(app.view.retryableId, null);
    app.view.onRetry(answer.id);
    await setImmediate();
    assert.ok(app.calls.every((c) => c.init.method === "GET"));
  },
);

test(
  "trusted attachment refusal is displayed without silently retrying",
  { timeout: 3000 },
  async (t) => {
    const app = mount(t, (_, init) =>
      init.method === "POST"
        ? new Response(null, {
            status: 400,
            headers: { "x-chat-error": "images-unsupported" },
          })
        : undefined,
    );
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() =>
      app.view.onAttachmentsChange!([
        {
          kind: "image",
          name: "photo.png",
          data: "data:image/png;base64,iVBORw0KGgo=",
        },
      ]),
    );
    app.view.onSend();
    await app.wait(() => !!app.view.error && !app.view.sending);
    assert.match(app.view.error!, /当前模型不支持图片/);
    assert.equal(app.calls.filter((c) => c.init.method === "POST").length, 1);
  },
);

test(
  "skill picker searches enabled pages only and selects a manual-only skill without sending",
  {
    timeout: 4000,
  },
  async (t) => {
    const second = {
      ...summary,
      name: "另一项",
      slug: "other",
      id: crypto.randomUUID(),
    };
    const searches: URLSearchParams[] = [];
    const app = mount(t, (url) => {
      if (!url.pathname.endsWith("/skills")) return;
      searches.push(url.searchParams);
      return url.searchParams.has("cursor")
        ? ok({
            list: [
              second,
              { ...summary, id: crypto.randomUUID(), enabled: false },
            ],
            nextCursor: null,
          })
        : ok({ list: [summary], nextCursor: "page2" });
    });
    await app.wait();
    const edit = (value: string, type = "insertText") =>
      flushSync(() => app.picker.edit(value, type));
    edit("/校对\n下一行", "insertFromPaste");
    edit("https://example.test/a");
    edit("");
    edit("/", "insertFromPaste");
    assert.equal(app.picker.search, null);
    assert.equal(searches.length, 0);
    edit("");
    edit("/");
    edit("/校", "insertCompositionText");
    flushSync(() => assert.ok(app.picker.handleKey("Enter", false)));
    assert.equal(app.view.skill, null);
    await app.wait(() => !!app.picker.highlighted);
    assert.equal(searches.at(-1)?.get("search"), "校");
    await app.picker.query.fetchNextPage();
    await app.wait(() => app.picker.items.length === 2);
    assert.equal(searches.at(-1)?.get("cursor"), "page2");
    assert.ok(
      searches.every(
        (p) => p.get("enabled") === "true" && !p.has("autoTrigger"),
      ),
    );
    const keys = app.query
      .getQueriesData({ queryKey: ["skills", "1"] })
      .map(([key]) => key);
    assert.ok(keys.length);
    assert.doesNotMatch(JSON.stringify(keys), /校/);
    const key = (value: string) =>
      flushSync(() => app.picker.handleKey(value, false));
    key("ArrowDown");
    assert.equal(app.picker.highlighted?.id, second.id);
    key("ArrowUp");
    key("Enter");
    assert.deepEqual(app.view.skill, manual);
    assert.equal(app.view.draft, "");
    edit("/");
    edit("/路径");
    key("Escape");
    assert.equal(app.view.draft, "/路径");
    assert.deepEqual(app.view.skill, manual);
    edit("/路径/文件");
    assert.equal(app.picker.search, null);
    flushSync(() => app.view.onSkillChange(null));
    assert.equal(app.view.skill, null);
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "button picker ignores late results and keeps the question through errors, retry and no matches",
  {
    timeout: 4000,
  },
  async (t) => {
    let release!: (value: Response) => void;
    let signal: AbortSignal | null | undefined;
    let reads = 0;
    const app = mount(t, (url, init) => {
      if (!url.pathname.endsWith("/skills")) return;
      if (!url.searchParams.has("search")) {
        signal = init.signal;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return ++reads === 1 ? fail(503) : ok({ list: [], nextCursor: null });
    });
    await app.wait();
    flushSync(() => {
      app.view.onDraftChange("原文 / 123");
      app.picker.open("button");
    });
    assert.ok(signal);
    flushSync(() => app.picker.open("button", "无匹配"));
    assert.ok(signal.aborted);
    release(ok({ list: [summary], nextCursor: null }));
    await app.wait(() => app.picker.failed);
    assert.ok(app.picker.handleKey("Enter", false));
    await app.picker.query.refetch();
    await app.wait(() => !app.picker.failed);
    assert.equal(app.picker.items.length, 0);
    assert.ok(app.picker.handleKey("Enter", false));
    assert.equal(app.view.draft, "原文 / 123");
    assert.equal(app.view.skill, null);
    app.switchUser();
    assert.equal(app.picker.search, null);
    assert.equal(app.view.draft, "");
    assert.deepEqual(
      app.query.getQueriesData({ queryKey: ["skills", "1"] }),
      [],
    );
  },
);

test(
  "a selection follows its conversation draft through navigation and module changes but never accounts",
  {
    timeout: 4000,
  },
  async (t) => {
    const app = mount(t, () => undefined);
    await app.wait();
    flushSync(() => {
      app.view.onSkillChange(manual);
      app.view.onDraftChange("原问题");
      app.workspace.selectView("skills");
    });
    flushSync(() => app.workspace.selectView("chat"));
    assert.deepEqual(app.view.skill, manual);
    app.render(other.id);
    assert.equal(app.view.skill, null);
    assert.equal(app.view.draft, "");
    app.render(current.id);
    assert.deepEqual(app.view.skill, manual);
    assert.equal(app.view.draft, "原问题");
    app.switchUser();
    app.render(current.id);
    assert.equal(app.view.skill, null);
    assert.equal(app.view.draft, "");
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "skill admission refusal restores the exact selection after creation without replay or fallback",
  {
    timeout: 4000,
  },
  async (t) => {
    const created = row("新对话");
    const app = mount(
      t,
      (url, init) => {
        if (url.pathname.endsWith(created.id)) return ok(created);
        if (init.method !== "POST") return;
        if (url.pathname.endsWith("/conversations")) return ok(created);
        return Response.json(
          { message: "private" },
          {
            status: 409,
            headers: { "X-Chat-Error": "skill-unavailable" },
          },
        );
      },
      null,
    );
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onSkillChange(manual);
      app.view.onDraftChange("  问题\n");
    });
    app.view.onSend();
    app.view.onSend();
    await app.wait(() => !!app.view.error && !app.view.sending);
    app.render(created.id);
    assert.equal(app.view.error, "技能不可用或已变更，请重新选择");
    assert.equal(app.view.draft, "  问题\n");
    assert.deepEqual(app.view.skill, manual);
    assert.deepEqual(app.view.messages, []);
    assert.deepEqual(app.paths, ["replace /chat/" + created.id]);
    const posts = app.calls.filter(({ init }) => init.method === "POST");
    assert.equal(posts.length, 2);
    const body = JSON.parse(String(posts[1].init.body));
    assert.deepEqual(body, {
      clientMessageId: body.clientMessageId,
      modelId: primary.id,
      content: "  问题\n",
      skillId: manual.id,
      skillVersion: manual.version,
    });
    assert.equal(JSON.parse(String(posts[0].init.body)).modelId, primary.id);
  },
);

test(
  "a failed skill stream keeps specific feedback after GET and offers explicit recovery without overwriting edits",
  {
    timeout: 4000,
  },
  async (t) => {
    const id = crypto.randomUUID();
    let clientMessageId = "";
    let failStream!: () => void;
    const app = mount(t, (url, init) => {
      if (init.method === "POST") {
        clientMessageId = JSON.parse(String(init.body)).clientMessageId;
        return createUIMessageStreamResponse({
          stream: new ReadableStream<UIMessageChunk>({
            start(controller) {
              controller.enqueue({ type: "start", messageId: id });
              controller.enqueue({ type: "text-start", id });
              failStream = () => {
                controller.enqueue({
                  type: "error",
                  errorText: "技能内容过长，请精简后重试",
                });
                controller.close();
              };
            },
          }),
        });
      }
      if (clientMessageId && url.pathname.endsWith("/messages"))
        return ok({
          list: [{ ...answer, id, status: "failed", clientMessageId }],
          nextCursor: null,
        });
    });
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onDraftChange("  原问题\n");
      app.view.onSkillChange(manual);
    });
    app.view.onSend();
    await app.wait(() => !!failStream && !app.view.draft);
    assert.equal(app.view.skill, null);
    flushSync(() => app.view.onDraftChange("下一轮"));
    failStream();
    await app.wait(() => app.view.retryableId === id);
    assert.equal(app.view.error, "技能内容过长，请精简后重试");
    assert.equal(app.view.draft, "下一轮");
    assert.equal(app.view.onRecoverDraft, undefined);
    assert.equal(app.view.messages.at(-1)?.skill, undefined);
    flushSync(() => app.view.onDraftChange(""));
    flushSync(() => app.view.onRecoverDraft!());
    assert.equal(app.view.draft, "  原问题\n");
    assert.deepEqual(app.view.skill, manual);
    assert.equal(
      app.calls.filter(({ init }) => init.method === "POST").length,
      1,
    );
  },
);

test(
  "retry sends no selected skill and duplicate JSON supplies the historical name when GET fails",
  {
    timeout: 4000,
  },
  async (t) => {
    let posted = false;
    const snapshot = { ...manual, name: "服务端原名", version: 1 };
    const app = mount(t, (url, init) => {
      if (init.method === "POST") {
        posted = true;
        const { clientMessageId } = JSON.parse(String(init.body));
        return ok({
          ...answer,
          clientMessageId,
          id: crypto.randomUUID(),
          status: "completed",
          skill: snapshot,
        });
      }
      if (posted && url.pathname.endsWith("/messages")) return fail(503);
    });
    await app.wait(() => !!app.view.retryableId);
    flushSync(() => {
      app.view.onDraftChange("其他草稿");
      app.view.onSkillChange(manual);
    });
    app.view.onRetry(answer.id);
    await app.wait(
      () => !!app.view.messages.at(-1)?.skill && !app.view.sending,
    );
    const posts = app.calls.filter(({ init }) => init.method === "POST");
    assert.equal(posts.length, 1);
    const body = JSON.parse(String(posts[0].init.body));
    assert.deepEqual(body, {
      clientMessageId: body.clientMessageId,
      retryOf: answer.id,
    });
    assert.deepEqual(app.view.messages.at(-1)?.skill, snapshot);
    assert.equal(app.view.draft, "其他草稿");
    assert.deepEqual(app.view.skill, manual);
  },
);

test(
  "completed turns read the actual assistant snapshot through the generated history client, including after reload",
  {
    timeout: 5000,
  },
  async (t) => {
    const history: (typeof answer & { skill?: typeof manual | null })[] = [];
    const snapshots = [
      { ...manual, name: "历史手选名称" },
      { ...manual, id: crypto.randomUUID(), name: "自动使用" },
      null,
    ];
    const app = mount(t, (url, init) => {
      if (!url.pathname.endsWith("/messages")) return;
      if (init.method === "GET") return ok({ list: history, nextCursor: null });
      const id = crypto.randomUUID();
      const { clientMessageId } = JSON.parse(String(init.body));
      history.push({
        ...answer,
        id,
        clientMessageId,
        content: "完成",
        status: "completed",
        skill: snapshots[history.length],
      });
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: id });
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({ type: "text-delta", id, delta: "完成" });
            controller.enqueue({ type: "text-end", id });
            controller.enqueue({ type: "finish", finishReason: "stop" });
            controller.close();
          },
        }),
      });
    });
    await app.wait(() => !app.view.sendDisabled);
    for (const [index, snapshot] of snapshots.entries()) {
      flushSync(() => {
        app.view.onDraftChange("问题" + index);
        if (!index) app.view.onSkillChange(manual);
      });
      app.view.onSend();
      await app.wait(
        () => !app.view.sendDisabled && app.view.messages.length === index + 1,
      );
      assert.deepEqual(app.view.messages.at(-1)?.skill, snapshot);
      assert.equal(app.view.skill, null);
      assert.equal(app.view.onRecoverDraft, undefined);
    }
    app.view.onReload();
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(
      app.view.messages.map((row) => row.skill),
      snapshots,
    );
    const posts = app.calls.filter(({ init }) => init.method === "POST");
    assert.equal(posts.length, 3);
    assert.ok(
      posts.slice(1).every(
        ({ init }) =>
          Object.keys(JSON.parse(String(init.body)))
            .sort()
            .join() === "clientMessageId,content,modelId",
      ),
    );
    assert.ok(!app.calls.some(({ url }) => url.pathname.endsWith("/skills")));
  },
);

test(
  "completed assistant history keeps generatedFiles after streaming and reload without resending attachments",
  {
    timeout: 5000,
  },
  async (t) => {
    const generated: ChatMessage["generatedFiles"] = [
      {
        id: crypto.randomUUID(),
        name: "report.md",
        kind: "text",
        sizeBytes: 13,
      },
    ];
    const { app, turns, begin, finish } = streamingChat(t);
    await begin();
    assert.equal(app.view.messages.at(-1)?.generatedFiles, undefined);
    finish(0, "tail", generated);
    await app.wait(() => !app.view.sendDisabled && !app.view.sending);
    assert.deepEqual(app.view.messages.at(-1)?.generatedFiles, generated);
    app.view.onReload();
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(app.view.messages.at(-1)?.generatedFiles, generated);
    flushSync(() => app.view.onDraftChange("second"));
    app.view.onSend();
    await app.wait(() => turns.length === 2);
    assert.deepEqual(Object.keys(turns[1].body).sort(), [
      "clientMessageId",
      "content",
      "modelId",
    ]);
    finish(1);
    await app.wait(() => !app.view.sendDisabled && !app.view.sending);
  },
);

test(
  "removing a library file drops only that reference and keeps the same-name local attachment and draft text",
  {
    timeout: 4000,
  },
  async (t) => {
    const { app, turns, finish } = streamingChat(t);
    await app.wait(() => !app.view.sendDisabled);
    const removedId = crypto.randomUUID();
    const keepId = crypto.randomUUID();
    const localSameName = {
      kind: "text" as const,
      name: "note.txt",
      text: "LOCAL",
    };
    const library = markLibraryAttachment(
      { kind: "text" as const, name: "note.txt", text: "LIBRARY" },
      removedId,
    );
    const keep = markLibraryAttachment(
      { kind: "text" as const, name: "keep.txt", text: "KEEP" },
      keepId,
    );
    flushSync(() => {
      app.view.onDraftChange("草稿正文");
      app.view.onAttachmentsChange!([localSameName, library, keep]);
    });
    window.dispatchEvent(
      new CustomEvent(LIBRARY_REMOVED, { detail: removedId }),
    );
    await app.wait(() => app.view.attachments?.length === 2);
    assert.equal(app.view.draft, "草稿正文");
    assert.deepEqual(app.view.attachments, [localSameName, keep]);
    app.view.onSend();
    await app.wait(() => turns.length === 1);
    assert.deepEqual(turns[0].body, {
      clientMessageId: turns[0].body.clientMessageId,
      content: "草稿正文",
      modelId: primary.id,
      attachments: [localSameName],
      fileRefs: [{ fileId: keepId, index: 1 }],
    });
    finish(0);
    await app.wait(() => !app.view.sending && !app.view.sendDisabled);
    assert.equal(app.view.draft, "");
  },
);

test(
  "a stopped manual turn can be recovered and is never reused automatically",
  {
    timeout: 4000,
  },
  async (t) => {
    const id = crypto.randomUUID();
    const app = mount(t, (_, init) => {
      if (init.method !== "POST") return;
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: id });
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({ type: "text-delta", id, delta: "生成中" });
            init.signal?.addEventListener("abort", () =>
              controller.error(init.signal?.reason),
            );
          },
        }),
      });
    });
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onDraftChange("原问题");
      app.view.onSkillChange(manual);
    });
    app.view.onSend();
    await app.wait(() => app.view.messages.at(-1)?.id === id);
    assert.equal(app.view.messages.at(-1)?.skill, undefined);
    app.view.onStop();
    await app.wait(() => !!app.view.onRecoverDraft);
    assert.equal(app.view.draft, "");
    assert.equal(app.view.skill, null);
    flushSync(() => app.view.onRecoverDraft!());
    assert.deepEqual(app.view.skill, manual);
    assert.equal(app.view.draft, "原问题");
    assert.equal(
      app.calls.filter(({ init }) => init.method === "POST").length,
      1,
    );
  },
);

test(
  "visiting skills keeps the selected conversation, search, draft and theme without navigating or sending",
  { timeout: 4000 },
  async (t) => {
    const app = mount(t, () => undefined);
    await app.wait();
    assert.equal(app.workspace.view, "chat");
    assert.equal(app.workspace.skillsMounted, false);
    assert.equal(app.workspace.userId, "1");
    app.search("  人工  ");
    await app.wait();
    flushSync(() => app.view.onDraftChange("  还没发送\n第二行  "));
    const reads = app.calls.length;
    flushSync(() => app.workspace.selectView("skills"));
    assert.equal(app.workspace.view, "skills");
    assert.ok(app.workspace.skillsMounted);
    flushSync(() => app.workspace.setAppearance("light"));
    flushSync(() => app.workspace.selectView("chat"));
    assert.ok(app.workspace.skillsMounted);
    assert.ok(app.workspace.light);
    assert.equal(app.view.conversationId, current.id);
    assert.equal(app.view.currentTitle, current.title);
    assert.equal(app.view.search, "  人工  ");
    assert.equal(app.view.draft, "  还没发送\n第二行  ");
    assert.deepEqual(app.view.messages, [answer]);
    assert.deepEqual(app.paths, []);
    assert.equal(app.calls.length, reads);
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "settings keeps the originating conversation and isolates appearance across accounts",
  { timeout: 4000 },
  async (t) => {
    const app = mount(t, () => undefined);
    await app.wait();
    const values = new Map<string, string>();
    const system = Object.assign(new EventTarget(), { matches: true });
    Object.assign(window, {
      localStorage: {
        getItem(key: string) {
          return values.get(key) ?? null;
        },
        setItem(key: string, value: string) {
          values.set(key, value);
        },
      },
      matchMedia: () => system,
    });
    flushSync(() => {
      app.view.onDraftChange("暂存的草稿");
      app.workspace.selectView("settings");
    });
    assert.equal(app.workspace.view, "settings");
    assert.equal(app.workspace.lastChat, "chat");
    flushSync(() => app.workspace.setAppearance("system"));
    assert.equal(app.workspace.light, true);
    flushSync(() => app.workspace.selectView(app.workspace.lastChat));
    assert.equal(app.view.draft, "暂存的草稿");
    assert.equal(app.view.conversationId, current.id);
    assert.deepEqual(app.paths, []);
    flushSync(() => {
      app.workspace.selectView("localAgent");
      app.workspace.selectView("settings");
    });
    assert.equal(app.workspace.lastChat, "localAgent");
    assert.equal(values.get("best.appearance.1"), "system");
    app.switchUser();
    await app.wait();
    assert.equal(app.workspace.appearance, "dark");
    assert.equal(app.workspace.view, "chat");
    assert.equal(app.view.draft, "");
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "a hidden conversation continues receiving text until an identity change cancels its stream",
  { timeout: 4000 },
  async (t) => {
    const id = crypto.randomUUID();
    let signal: AbortSignal | null | undefined;
    let append!: (delta: string) => void;
    const app = mount(t, (_, init) => {
      if (init.method !== "POST") return;
      signal = init.signal;
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue({ type: "start", messageId: id });
            controller.enqueue({ type: "text-start", id });
            append = (delta) =>
              controller.enqueue({ type: "text-delta", id, delta });
            append("首段");
            init.signal?.addEventListener("abort", () =>
              controller.error(init.signal?.reason),
            );
          },
        }),
      });
    });
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("问题"));
    app.view.onSend();
    await app.wait(() => app.view.messages.at(-1)?.content === "首段");
    flushSync(() => {
      app.view.onDraftChange("下一问");
      app.workspace.selectView("skills");
    });
    const optimistic = app.view.messages.find((row) => row.role === "user");
    assert.ok(optimistic);
    assert.equal(optimistic.id, optimistic.clientMessageId);
    assert.equal(app.view.pluginHistory?.has(optimistic), false);
    append("续段");
    await app.wait(() => app.view.messages.at(-1)?.content === "首段续段");
    assert.equal(signal?.aborted, false);
    app.switchUser();
    await app.wait();
    assert.ok(signal?.aborted);
    assert.equal(app.workspace.view, "chat");
    assert.equal(app.view.sending, false);
    assert.equal(app.view.draft, "");
    assert.deepEqual(app.view.messages, []);
    assert.deepEqual(app.paths, []);
    assert.equal(
      app.calls.filter(({ init }) => init.method === "POST").length,
      1,
    );
  },
);

test(
  "failed logout from skills can be retried without exposing the previous account to the next user",
  { timeout: 4000 },
  async (t) => {
    const app = mount(t, () => undefined, null);
    await app.wait();
    const logout = t.mock.method(app.auth, "logout", async () => {
      throw new SessionError("secret");
    });
    flushSync(() => {
      app.view.onDraftChange("上个账号的草稿");
      app.workspace.selectView("skills");
      app.workspace.setAppearance("light");
    });
    flushSync(() => app.workspace.onLogout());
    assert.equal(app.workspace.logoutStatus, "pending");
    await app.wait(() => app.workspace.logoutStatus === "failed");
    assert.equal(app.workspace.view, "skills");
    assert.equal(app.view.draft, "上个账号的草稿");
    flushSync(() => app.workspace.onLogout());
    assert.equal(logout.mock.callCount(), 2);
    app.switchUser();
    await app.wait();
    assert.equal(app.workspace.logoutStatus, "idle");
    assert.equal(app.workspace.userId, "2");
    assert.equal(app.workspace.username, "two");
    assert.equal(app.workspace.view, "chat");
    assert.equal(app.workspace.skillsMounted, false);
    assert.equal(app.workspace.light, false);
    assert.equal(app.view.draft, "");
  },
);

test(
  "initial load, error and no access are distinct; even a single non-default requires selection",
  { timeout: 4000 },
  async (t) => {
    let reads = 0;
    const app = mount(
      t,
      (url) => {
        if (!url.pathname.endsWith("/models")) return;
        reads++;
        if (reads === 1) return fail(500);
        return ok({ list: reads === 2 ? [] : [alternate] });
      },
      null,
    );
    assert.deepEqual(app.view.model, { kind: "loading" });
    flushSync(() => app.view.onDraftChange("草稿"));
    await app.wait(() => app.view.model?.kind === "error");
    app.view.onSend();
    app.view.onReloadModels();
    await app.wait(() => app.view.model?.kind === "empty");
    app.view.onSend();
    app.view.onReloadModels();
    await app.wait(() => app.view.model?.kind === "select");
    assert.ok(app.view.sendDisabled);
    app.view.onSelectModel(primary.id);
    app.view.onSend();
    flushSync(() => app.view.onSelectModel(alternate.id));
    assert.equal(app.view.sendDisabled, false);
    assert.equal(app.view.draft, "草稿");
    assert.equal(reads, 3);
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "an explicit model survives default changes, cannot fall back when revoked, and is cleared for a new chat",
  { timeout: 4000 },
  async (t) => {
    let list = [alternate, primary];
    const app = mount(
      t,
      (url) => {
        if (url.pathname.endsWith("/models")) return ok({ list });
      },
      null,
    );
    await app.wait(() => !app.view.sendDisabled);
    const choice = () =>
      app.view.model?.kind === "select" ? app.view.model.selected : undefined;
    assert.deepEqual(choice(), primary);
    flushSync(() => app.view.onSelectModel(alternate.id));
    list = [primary];
    window.dispatchEvent(new Event("focus"));
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.equal(choice(), undefined);
    assert.ok(app.view.sendDisabled);
    list = [primary, alternate];
    app.view.onReloadModels();
    await app.wait(() => !app.view.sendDisabled);
    assert.deepEqual(choice(), alternate);
    app.view.onNew();
    await app.wait(() => choice()?.id === primary.id);
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "first send snapshots the chosen UUID across URL promotion, focus revocation and stop",
  { timeout: 4000 },
  async (t) => {
    let allowed = true;
    let signal: AbortSignal | null | undefined;
    const created = { ...row("首次对话"), modelId: alternate.id };
    const id = crypto.randomUUID();
    const app = mount(
      t,
      (url, init) => {
        if (url.pathname.endsWith("/models"))
          return ok({ list: allowed ? [primary, alternate] : [primary] });
        if (url.pathname.endsWith(created.id)) return ok(created);
        if (init.method !== "POST") return;
        if (url.pathname.endsWith("/conversations")) return ok(created);
        signal = init.signal;
        return createUIMessageStreamResponse({
          stream: new ReadableStream<UIMessageChunk>({
            start(controller) {
              controller.enqueue({ type: "start", messageId: id });
              controller.enqueue({ type: "text-start", id });
              controller.enqueue({ type: "text-delta", id, delta: "首段" });
              init.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason),
              );
            },
          }),
        });
      },
      null,
    );
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onSelectModel(alternate.id);
      app.view.onDraftChange("测试");
    });
    app.view.onSend();
    app.view.onSend();
    await app.wait(() => app.view.messages.at(-1)?.content === "首段");
    assert.deepEqual(selectedModel(app), alternate);
    assert.deepEqual(app.paths, ["replace /chat/" + created.id]);
    flushSync(() => {
      app.view.onDraftChange("下一问");
      app.workspace.selectView("skills");
    });
    app.render(created.id);
    assert.equal(app.workspace.view, "skills");
    flushSync(() => app.workspace.selectView("chat"));
    assert.equal(app.view.draft, "下一问");
    assert.equal(app.view.messages.at(-1)?.content, "首段");
    assert.deepEqual(app.paths, ["replace /chat/" + created.id]);
    assert.equal(app.view.messages.at(-1)?.modelId, alternate.id);
    allowed = false;
    window.dispatchEvent(new Event("focus"));
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.equal(signal?.aborted, false);
    assert.ok(app.view.canStop);
    app.view.onStop();
    await app.wait(() => !app.view.sending);
    assert.equal(signal?.aborted, true);
    const posts = app.calls.filter(({ init }) => init.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(JSON.parse(String(posts[0].init.body)).modelId, alternate.id);
    assert.equal(
      posts[1].url.pathname,
      "/api/agent/conversations/" + created.id + "/messages",
    );
    assert.deepEqual(
      Object.keys(JSON.parse(String(posts[1].init.body))).sort(),
      ["clientMessageId", "content", "modelId"],
    );
  },
);

test(
  "creation refusal keeps the original draft and invalidates a previously allowed default",
  { timeout: 4000 },
  async (t) => {
    let posts = 0;
    const app = mount(
      t,
      (url, init) => {
        if (init.method === "POST") {
          posts++;
          return fail(403);
        }
        if (posts && url.pathname.endsWith("/models"))
          return ok({ list: [{ ...alternate, isDefault: true }] });
      },
      null,
    );
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("  想问的事情  "));
    app.view.onSend();
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.equal(app.view.draft, "  想问的事情  ");
    assert.equal(app.view.createdChat, undefined);
    assert.ok(app.view.sendDisabled);
    assert.equal(posts, 1);
    assert.deepEqual(app.paths, []);
  },
);

test(
  "send and retry 403 refresh access without replay, keep history and preserve newer edits",
  { timeout: 4000 },
  async (t) => {
    let release: (() => void) | undefined;
    let allowed = true;
    let posts = 0;
    const app = mount(t, (url, init) => {
      if (url.pathname.endsWith("/models"))
        return ok({ list: allowed ? [primary] : [alternate] });
      if (init.method === "POST") {
        posts++;
        allowed = false;
        if (posts > 1) return fail(403);
        return new Promise<Response>((resolve) => {
          release = () => resolve(fail(403));
        });
      }
    });
    await app.wait(() => !!app.view.retryableId);
    flushSync(() => app.view.onDraftChange("  原文  "));
    app.view.onSend();
    await app.wait(() => !!release && !app.view.draft);
    flushSync(() => app.view.onDraftChange("后续编辑"));
    release!();
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.deepEqual(app.view.model, {
      kind: "select",
      options: [alternate],
      selected: undefined,
      revoked: true,
    });
    assert.deepEqual(app.view.messages, [answer]);
    assert.equal(app.view.retryableId, null);
    assert.ok(app.view.sendDisabled);
    app.view.onSend();
    app.view.onRetry(answer.id);
    assert.equal(posts, 1);
    assert.equal(app.view.draft, "  原文  \n后续编辑");
    allowed = true;
    window.dispatchEvent(new Event("focus"));
    await app.wait(() => !!app.view.retryableId);
    assert.deepEqual(selectedModel(app), primary);
    app.view.onRetry(answer.id);
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.equal(posts, 2);
    assert.equal(app.view.draft, "  原文  \n后续编辑");
    assert.deepEqual(app.view.messages, [answer]);
  },
);

test(
  "a 403 alone is not proof of revocation when the refreshed list still allows the model",
  { timeout: 4000 },
  async (t) => {
    let reads = 0;
    const app = mount(t, (url, init) => {
      if (url.pathname.endsWith("/models")) reads++;
      if (init.method === "POST") return fail(403);
    });
    await app.wait(() => !!app.view.retryableId);
    const before = reads;
    app.view.onRetry(answer.id);
    await app.wait(() => !!app.view.error && !!app.view.retryableId);
    assert.ok(reads > before);
    assert.equal(
      app.calls.filter(({ init }) => init.method === "POST").length,
      1,
    );
    assert.deepEqual(selectedModel(app), primary);
    assert.doesNotMatch(app.view.error!, /secret|停用|撤权/);
    assert.equal(app.view.sendDisabled, false);
  },
);

test(
  "an identity change cancels pending model reads and drops selection and draft",
  { timeout: 4000 },
  async (t) => {
    let reads = 0;
    let release!: (response: Response) => void;
    let signal: AbortSignal | null | undefined;
    const app = mount(
      t,
      (url, init) => {
        if (!url.pathname.endsWith("/models")) return;
        if (++reads === 2) {
          signal = init.signal;
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        if (reads > 2) return ok({ list: [alternate] });
      },
      null,
    );
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => {
      app.view.onSelectModel(alternate.id);
      app.view.onDraftChange("私密草稿");
    });
    app.view.onReloadModels();
    while (!signal) await delay(5, undefined, { signal: t.signal });
    app.switchUser();
    assert.ok(signal.aborted);
    release(ok({ list: [primary] }));
    await app.wait(() => app.view.model?.kind === "select");
    assert.deepEqual(app.view.model, {
      kind: "select",
      options: [alternate],
      selected: undefined,
      revoked: false,
    });
    assert.equal(app.view.draft, "");
    assert.ok(app.view.sendDisabled);
    assert.deepEqual(app.query.getQueriesData({ queryKey: ["chat", 1] }), []);
  },
);

test(
  "a deep link gets its saved title without walking pages, and changing searches aborts older reads",
  { timeout: 4000 },
  async (t) => {
    const searches: string[] = [];
    let release!: (response: Response) => void;
    let oldSignal: AbortSignal | null | undefined;
    const app = mount(t, (url, init) => {
      if (!url.pathname.endsWith("/conversations")) return;
      const term = url.searchParams.get("search") ?? "";
      searches.push(term);
      if (!term) return page([other], "another-page");
      if (term === "旧") {
        oldSignal = init.signal;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return page([]);
    });
    await app.wait(() => app.view.currentTitle === current.title);
    assert.deepEqual(selectedModel(app), primary);
    assert.deepEqual(searches, [""]);
    assert.equal(
      app.calls.filter(({ url }) => url.pathname.endsWith(current.id)).length,
      1,
    );
    app.search("不要发送");
    app.search(" 旧 ");
    assert.equal(app.view.search, " 旧 ");
    assert.equal(app.view.loadingConversations, true);
    assert.deepEqual(app.view.conversations, []);
    while (!oldSignal) await delay(5, undefined, { signal: t.signal });
    app.search(" 新 ");
    assert.equal(oldSignal.aborted, true);
    assert.equal(app.view.currentTitle, current.title);
    await app.wait();
    release(page([current]));
    await app.wait();
    assert.deepEqual(app.view.conversations, []);
    assert.equal(app.view.currentTitle, current.title);
    assert.deepEqual(app.view.messages, [answer]);
    assert.equal(app.view.error, null);
    assert.ok(app.query.getQueryData([...conversationKeys.lists(1), "新"]));
    app.search("   ");
    await app.wait();
    assert.deepEqual(searches, ["", "旧", "新", ""]);
    assert.deepEqual(app.view.conversations, [other]);
    assert.deepEqual(app.paths, []);
  },
);

test(
  "search pagination retries only the failed page, deduplicates and resets cursors on a new term",
  { timeout: 4000 },
  async (t) => {
    const cursors: (string | null)[] = [];
    const pinned = { ...other, pinnedAt: now };
    const app = mount(t, (url) => {
      if (!url.searchParams.has("search")) return;
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      if (!cursor) return page([pinned], "opaque&+");
      if (cursors.length === 2) return fail(500);
      return page([pinned, current]);
    });
    await app.wait();
    app.search("正文");
    await app.wait();
    app.view.onMoreConversations();
    await app.wait(() => !!app.view.conversationsError);
    assert.doesNotMatch(app.view.conversationsError!, /secret/);
    assert.equal(app.view.error, null);
    app.view.onReloadConversations();
    await app.wait(() => !app.view.conversationsError);
    assert.deepEqual(app.view.conversations, [pinned, current]);
    app.view.onSelect(other.id);
    assert.deepEqual(app.paths, ["push /chat/" + other.id]);
    app.render(other.id);
    assert.equal(app.view.currentTitle, other.title);
    assert.deepEqual(selectedModel(app), alternate);
    app.search("下一次");
    assert.equal(app.view.currentTitle, other.title);
    assert.deepEqual(selectedModel(app), alternate);
    await app.wait();
    assert.deepEqual(cursors, [null, "opaque&+", "opaque&+", null]);
  },
);

test(
  "writes normalize titles, reject mixed input and reconcile filtered membership and global order",
  { timeout: 4000 },
  async (t) => {
    let saved = current;
    const bodies: unknown[] = [];
    const app = mount(t, (url, init) => {
      if (init.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        saved =
          "title" in body
            ? { ...saved, title: body.title }
            : { ...saved, pinnedAt: body.pinned ? now : null };
        return ok(saved);
      }
      if (url.pathname.endsWith("/conversations")) {
        if (url.searchParams.has("search"))
          return page(saved.title === current.title ? [saved] : []);
        return page(saved.pinnedAt ? [saved, other] : [other, saved]);
      }
      if (url.pathname.endsWith(current.id)) return ok(saved);
    });
    await app.wait();
    app.search(current.title);
    await app.wait();
    const id = current.id;
    await assert.rejects(
      app.view.onUpdateConversation(id, { title: " ", pinned: true }),
      /标题/,
    );
    await assert.rejects(
      app.view.onUpdateConversation(id, { title: "标题", pinned: false }),
      /标题/,
    );
    await assert.rejects(
      app.view.onUpdateConversation(id, { title: "  " }),
      /标题/,
    );
    const title = "新".repeat(100);
    await app.view.onUpdateConversation(id, { title: "  " + title + "  " });
    await app.wait(() => app.view.conversations.length === 0);
    assert.equal(app.view.currentTitle, title);
    app.search("");
    await app.wait();
    for (const pinned of [true, false]) {
      await app.view.onUpdateConversation(id, { pinned });
      await app.wait(
        () => app.view.conversations[0]?.id === (pinned ? id : other.id),
      );
      assert.deepEqual(
        app.view.conversations,
        pinned ? [saved, other] : [other, saved],
      );
      assert.equal(saved.updatedAt, current.updatedAt);
    }
    assert.deepEqual(bodies, [{ title }, { pinned: true }, { pinned: false }]);
    assert.deepEqual(
      app.query.getQueryData(conversationKeys.detail(1, id)),
      saved,
    );
  },
);

test(
  "pin, unpin and delete each re-read from the first page and use only fresh cursors",
  { timeout: 4000 },
  async (t) => {
    const third = row("第三条");
    let rows = [other, current, third];
    const reads: (string | null)[] = [];
    let revision = 0;
    const app = mount(t, (url, init) => {
      if (init.method === "PATCH") {
        revision++;
        const pinned = JSON.parse(String(init.body)).pinned;
        const changed = { ...current, pinnedAt: pinned ? now : null };
        rows = pinned ? [changed, other, third] : [other, changed, third];
        return ok(changed);
      }
      if (init.method === "DELETE") {
        revision++;
        rows = [current, third];
        return ok(null);
      }
      if (!url.searchParams.has("search")) return;
      const cursor = url.searchParams.get("cursor");
      reads.push(cursor);
      if (!cursor) return page(rows.slice(0, 1), "page-" + revision);
      return cursor === "page-" + revision ? page(rows.slice(1)) : fail(400);
    });
    await app.wait();
    app.search("正文");
    await app.wait();
    app.view.onMoreConversations();
    await app.wait(() => app.view.conversations.length === 3);
    for (const pinned of [true, false]) {
      await app.view.onUpdateConversation(current.id, { pinned });
      await app.wait(() => app.view.conversations[0]?.id === rows[0].id);
      assert.deepEqual(app.view.conversations, rows);
    }
    await app.view.onDeleteConversation(other.id);
    await app.wait(() => app.view.conversations.length === 2);
    assert.deepEqual(app.view.conversations, rows);
    assert.deepEqual(reads, [
      null,
      "page-0",
      null,
      "page-1",
      null,
      "page-2",
      null,
      "page-3",
    ]);
    assert.deepEqual(app.paths, []);
  },
);

test(
  "deleting the active conversation drops history, drafts and title even if an older request finishes late",
  { timeout: 4000 },
  async (t) => {
    let deleted = false;
    let hold = false;
    let release!: (response: Response) => void;
    let historySignal: AbortSignal | null | undefined;
    const app = mount(t, (url, init) => {
      if (init.method === "DELETE") {
        deleted = true;
        return ok(null);
      }
      if (deleted && url.pathname.includes(current.id)) return fail(404);
      if (deleted && url.pathname.endsWith("/conversations"))
        return page([other]);
      if (hold && url.pathname.endsWith("/messages")) {
        historySignal = init.signal;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
    });
    await app.wait(() => !!app.view.retryableId);
    flushSync(() => app.view.onDraftChange("私密草稿"));
    assert.equal(app.view.draft, "私密草稿");
    const key = conversationKeys.messages(1, current.id);
    const unrelated = conversationKeys.messages(2, current.id);
    app.query.setQueryData(unrelated, "different user");
    hold = true;
    app.view.onReload();
    while (!historySignal) await delay(5, undefined, { signal: t.signal });
    await app.view.onDeleteConversation(current.id);
    await app.wait(() => app.view.conversationId === null);
    assert.equal(historySignal.aborted, true);
    release(ok({ list: [answer], nextCursor: null }));
    app.render(null);
    await app.wait();
    assert.deepEqual(app.paths, ["replace /chat"]);
    assert.equal(app.query.getQueryData(key), undefined);
    assert.equal(
      app.query.getQueryData(conversationKeys.detail(1, current.id)),
      undefined,
    );
    assert.equal(app.query.getQueryData(unrelated), "different user");
    app.render(current.id);
    assert.deepEqual(app.view.messages, []);
    assert.equal(app.view.draft, "");
    await app.wait(() => !!app.view.error);
    assert.match(app.view.error!, /不存在/);
    assert.equal(app.view.currentTitle, null);
    assert.equal(app.view.retryableId, null);
    assert.ok(app.view.sendDisabled);
    assert.deepEqual(app.view.messages, []);
  },
);

test(
  "writes reject duplicate clicks and expose safe conflict, authentication, network and missing errors",
  { timeout: 4000 },
  async (t) => {
    let status = 409;
    const app = mount(t, (url, init) => {
      if (init.method === "GET") {
        if (status === 404 && url.pathname.endsWith("/conversations"))
          return page([current]);
        return;
      }
      if (!status) throw new TypeError("secret");
      if (status === 1) throw new SessionError("secret");
      return fail(status);
    });
    await app.wait();
    const first = app.view.onDeleteConversation(other.id);
    await Promise.all([
      assert.rejects(first, /先停止/),
      assert.rejects(app.view.onDeleteConversation(other.id), /正在进行/),
    ]);
    for (const [code, expected] of [
      [401, /登录/],
      [1, /登录/],
      [0, /网络/],
      [404, /不存在/],
    ] as const) {
      status = code;
      await assert.rejects(
        app.view.onUpdateConversation(other.id, { pinned: true }),
        (error: Error) => {
          assert.match(error.message, expected);
          assert.doesNotMatch(error.message, /secret/);
          return true;
        },
      );
    }
    await app.wait(() => app.view.conversations.length === 1);
    assert.equal(
      app.calls.filter(({ init }) => init.method !== "GET").length,
      5,
    );
    assert.deepEqual(app.view.conversations, [current]);
    assert.deepEqual(app.view.messages, [answer]);
    assert.deepEqual(app.paths, []);
  },
);

test(
  "a delayed deletion follows the latest route and preserves another conversation's draft",
  { timeout: 4000 },
  async (t) => {
    let release: (() => void) | undefined;
    let deleted = false;
    const app = mount(t, (url, init) => {
      if (init.method === "DELETE")
        return new Promise<Response>((resolve) => {
          release = () => {
            deleted = true;
            resolve(ok(null));
          };
        });
      if (deleted && url.pathname.endsWith("/conversations"))
        return page([other]);
    });
    await app.wait();
    const pending = app.view.onDeleteConversation(current.id);
    await app.wait(() => !!release && !!app.view.sendDisabled);
    app.render(other.id);
    await app.wait();
    flushSync(() => app.view.onDraftChange("另一条草稿"));
    release!();
    await pending;
    await app.wait(() => app.view.conversations.length === 1);
    assert.equal(app.view.draft, "另一条草稿");
    assert.equal(app.view.currentTitle, other.title);
    assert.equal(app.view.conversationId, other.id);
    assert.deepEqual(app.paths, []);
  },
);

test(
  "switching identity cancels the write and ignores a late success",
  { timeout: 4000 },
  async (t) => {
    let release!: (response: Response) => void;
    let writeSignal: AbortSignal | null | undefined;
    const app = mount(t, (url, init) => {
      if (init.method === "DELETE") {
        writeSignal = init.signal;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      if (writeSignal && url.pathname.endsWith("/conversations"))
        return page([other]);
    });
    await app.wait();
    app.search("之前的搜索");
    await app.wait();
    flushSync(() => app.view.onDraftChange("私密草稿"));
    const pending = assert.rejects(
      app.view.onDeleteConversation(current.id),
      /登录/,
    );
    while (!writeSignal) await delay(5, undefined, { signal: t.signal });
    app.switchUser();
    assert.equal(writeSignal.aborted, true);
    release(ok(null));
    await pending;
    await app.wait();
    assert.equal(app.view.search, "");
    assert.equal(app.view.draft, "");
    assert.deepEqual(app.view.messages, []);
    assert.deepEqual(app.view.conversations, [other]);
    assert.deepEqual(app.paths, []);
    assert.deepEqual(app.query.getQueriesData({ queryKey: ["chat", 1] }), []);
  },
);

test(
  "search and deleting another row preserve the first streaming chunk and block deletion of the active turn",
  { timeout: 4000 },
  async (t) => {
    let signal: AbortSignal | null | undefined;
    let removed = false;
    const id = crypto.randomUUID();
    const app = mount(t, (url, init) => {
      if (init.method === "POST") {
        signal = init.signal;
        return createUIMessageStreamResponse({
          stream: new ReadableStream<UIMessageChunk>({
            start(controller) {
              controller.enqueue({ type: "start", messageId: id });
              controller.enqueue({ type: "text-start", id });
              controller.enqueue({ type: "text-delta", id, delta: "首段" });
              init.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason),
              );
            },
          }),
        });
      }
      if (init.method === "DELETE") {
        removed = true;
        return ok(null);
      }
      if (url.searchParams.has("search")) return page(removed ? [] : [other]);
    });
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("新问题"));
    app.view.onSend();
    await app.wait(() => app.view.messages.at(-1)?.content === "首段");
    app.search("完全不匹配");
    await app.wait();
    await assert.rejects(app.view.onDeleteConversation(current.id), /先停止/);
    await app.view.onDeleteConversation(other.id);
    await app.wait(() => !app.view.conversations.length);
    assert.equal(app.view.currentTitle, current.title);
    assert.equal(app.view.messages.at(-1)?.content, "首段");
    assert.equal(app.view.sending, true);
    assert.equal(signal?.aborted, false);
    assert.equal(
      app.calls.filter(({ init }) => init.method === "DELETE").length,
      1,
    );
    app.view.onStop();
    await app.wait(() => !app.view.sending);
    assert.equal(signal?.aborted, true);
  },
);

test(
  "only an explicit retry of an eligible redacted answer submits once, with no prior approval or new selection",
  { timeout: 4000 },
  async (t) => {
    const stopped = {
      ...answer,
      redacted: true,
      retryable: true,
      content: "当前无权查看此回答",
    };
    const posts: RequestInit[] = [];
    let next: typeof answer | undefined;
    const app = mount(
      t,
      (url, init) => {
        if (!url.pathname.endsWith("/messages")) return;
        if (init.method === "GET")
          return ok({
            list: next ? [stopped, next] : [stopped],
            nextCursor: null,
          });
        posts.push(init);
        const input = JSON.parse(String(init.body));
        next = {
          ...answer,
          id: crypto.randomUUID(),
          clientMessageId: input.clientMessageId,
          status: "completed",
        };
        return ok(next);
      },
      current.id,
      new AbortController().signal,
    );
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(app.view.retryableId, stopped.id);
    assert.equal(app.view.confirmation, undefined);
    assert.equal(posts.length, 0);
    flushSync(() => {
      app.view.onDraftChange("其他草稿");
      app.view.onSkillChange(manual);
      app.view.tools!.change([
        {
          id: "mcp.t" + crypto.randomUUID().replaceAll("-", "") + "@2",
          name: "其他工具",
          service: "其他服务",
          description: "不可替换原选择",
          connectionId: crypto.randomUUID(),
          serviceId: crypto.randomUUID(),
          transport: "streamable-http",
          revision: 2,
          hasCredential: false,
        },
      ]);
    });
    app.view.onRetry(crypto.randomUUID());
    assert.equal(posts.length, 0);
    app.view.onRetry(stopped.id);
    app.view.onRetry(stopped.id);
    await app.wait(() => !!next && !app.view.sendDisabled);
    assert.equal(posts.length, 1);
    const input = JSON.parse(String(posts[0].body));
    assert.deepEqual(input, {
      clientMessageId: next!.clientMessageId,
      retryOf: stopped.id,
    });
    assert.notEqual(input.clientMessageId, stopped.clientMessageId);
    assert.equal(app.view.retryableId, null);
    assert.equal(app.view.messages[0].retryable, undefined);
    assert.equal(app.view.draft, "其他草稿");
    assert.equal(app.view.skill, manual);
    assert.ok(
      !app.calls.some(({ url }) => url.pathname.includes("/approvals")),
    );
  },
);

test(
  "redacted retry rechecks history after rejection and cannot survive loss of the tool grant",
  { timeout: 4000 },
  async (t) => {
    let posts = 0;
    const app = mount(
      t,
      (url, init) => {
        if (!url.pathname.endsWith("/messages")) return;
        if (init.method === "POST") {
          posts++;
          return fail(403);
        }
        const item = {
          ...answer,
          content: "",
          redacted: true,
          ...(!posts && { retryable: true }),
        };
        return ok({ list: [item], nextCursor: null });
      },
      current.id,
      new AbortController().signal,
    );
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(app.view.retryableId, answer.id);
    app.view.onRetry(answer.id);
    await app.wait(() => !!app.view.error && !app.view.sendDisabled);
    assert.equal(app.view.retryableId, null);
    assert.equal(app.view.messages.at(-1)?.retryable, undefined);
    app.view.onRetry(answer.id);
    assert.equal(posts, 1);
  },
);

test(
  "a withdrawn MCP directory invalidates even a previously rendered retry handler",
  { timeout: 4000 },
  async (t) => {
    const directory = new AbortController();
    const app = mount(
      t,
      (url, init) => {
        if (url.pathname.endsWith("/messages") && init.method === "GET")
          return ok({
            list: [
              {
                ...answer,
                status: "failed",
                content: "",
                redacted: true,
                retryable: true,
              },
            ],
            nextCursor: null,
          });
      },
      current.id,
      directory.signal,
    );
    await app.wait(() => !app.view.sendDisabled);
    assert.equal(app.view.retryableId, answer.id);
    const previous = app.view.onRetry;
    flushSync(() => directory.abort());
    assert.equal(app.view.retryableId, null);
    previous(answer.id);
    await setImmediate();
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "a focus refresh keeps only a pending retry target and never replays a blocked click",
  { timeout: 4000 },
  async (t) => {
    const stopped = { ...answer, content: "", redacted: true, retryable: true };
    let pending: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
    let posts = 0;
    const app = mount(
      t,
      (url, init) => {
        if (url.pathname.endsWith("/models")) return pending?.promise;
        if (!url.pathname.endsWith("/messages")) return;
        if (init.method === "GET")
          return ok({ list: [stopped], nextCursor: null });
        posts++;
        return fail(403);
      },
      current.id,
      new AbortController().signal,
    );
    await app.wait(() => app.view.retryableId === stopped.id);
    const before = app.view.onRetry;
    pending = Promise.withResolvers<Response>();
    window.dispatchEvent(new Event("focus"));
    assert.equal(before(stopped.id), "checking");
    app.render(current.id);
    assert.equal(app.view.retryableId, null);
    assert.equal(app.view.checkingRetryId, stopped.id);
    assert.equal(app.view.sendDisabled, true);
    app.view.onRetry(stopped.id);
    pending.resolve(ok({ list: [primary] }));
    pending = undefined;
    await app.wait(() => app.view.retryableId === stopped.id);
    assert.equal(app.view.checkingRetryId, null);
    assert.equal(posts, 0);
    app.view.onRetry(stopped.id);
    await app.wait(() => !!app.view.error);
    assert.equal(posts, 1);
  },
);

test(
  "a revoked model removes the pending retry and invalidates the pre-focus callback",
  { timeout: 4000 },
  async (t) => {
    const pending = Promise.withResolvers<Response>();
    let refresh = false;
    const app = mount(t, (url) => {
      if (refresh && url.pathname.endsWith("/models")) return pending.promise;
    });
    await app.wait(() => app.view.retryableId === answer.id);
    const before = app.view.onRetry;
    refresh = true;
    window.dispatchEvent(new Event("focus"));
    app.render(current.id);
    assert.equal(app.view.checkingRetryId, answer.id);
    assert.equal(app.view.retryableId, null);
    pending.resolve(ok({ list: [alternate] }));
    await app.wait(
      () => app.view.model?.kind === "select" && app.view.model.revoked,
    );
    assert.equal(app.view.checkingRetryId, null);
    assert.equal(app.view.retryableId, null);
    before(answer.id);
    app.view.onRetry(answer.id);
    await setImmediate();
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "a history refresh cannot restore a redacted retry after its eligibility disappears",
  { timeout: 4000 },
  async (t) => {
    const pending = Promise.withResolvers<Response>();
    const hidden = { ...answer, content: "", redacted: true };
    let refresh = false;
    const app = mount(
      t,
      (url, init) => {
        if (!url.pathname.endsWith("/messages") || init.method !== "GET")
          return;
        return refresh
          ? pending.promise
          : ok({ list: [{ ...hidden, retryable: true }], nextCursor: null });
      },
      current.id,
      new AbortController().signal,
    );
    await app.wait(() => app.view.retryableId === answer.id);
    const before = app.view.onRetry;
    refresh = true;
    const read = app.query.refetchQueries({
      queryKey: conversationKeys.messages(1, current.id),
    });
    assert.equal(before(answer.id), "checking");
    app.render(current.id);
    assert.equal(app.view.checkingRetryId, answer.id);
    assert.equal(app.view.retryableId, null);
    pending.resolve(ok({ list: [hidden], nextCursor: null }));
    await read;
    await app.wait(() => !app.view.messages.at(-1)?.retryable);
    assert.equal(app.view.checkingRetryId, null);
    assert.equal(app.view.retryableId, null);
    before(answer.id);
    app.view.onRetry(answer.id);
    await setImmediate();
    assert.ok(app.calls.every(({ init }) => init.method === "GET"));
  },
);

test(
  "only current authenticated history objects can anchor plugins; navigation and failed reads retire them",
  { timeout: 4000 },
  async (t) => {
    const question = {
      ...answer,
      role: "user",
      id: answer.parentId,
      parentId: null,
      status: "completed",
      content: "问题",
    };
    let failed = false;
    const app = mount(t, (url) => {
      if (!url.pathname.endsWith("/messages")) return;
      if (failed) return fail(403);
      return ok({
        list: [
          question,
          answer,
          { ...question, id: crypto.randomUUID(), conversationId: other.id },
        ],
        nextCursor: null,
      });
    });
    assert.equal(Boolean(app.view.pluginHistory), false);
    await app.wait(() => !!app.view.pluginHistory);
    const stored = app.view.messages[0];
    assert.equal(app.view.pluginHistory?.size, 1);
    assert.ok(app.view.pluginHistory?.has(stored));
    assert.ok(!app.view.pluginHistory?.has({ ...stored }));
    assert.ok(!app.view.pluginHistory?.has(app.view.messages[1]));
    failed = true;
    app.view.onReload();
    await app.wait(() => !!app.view.error);
    assert.equal(app.view.pluginHistory, undefined);
    app.render(other.id);
    assert.equal(app.view.pluginHistory, undefined);
    app.switchUser();
    await app.wait();
    assert.equal(app.view.pluginHistory, undefined);
  },
);

async function selectCalendar(
  app: ReturnType<typeof mount>,
  f: ReturnType<typeof calendar>,
) {
  await app.wait(() => !!app.view.tools && !app.view.sendDisabled);
  const tools = f.tools(app.view.tools)!;
  const options = await tools.plugins![0].open(new AbortController().signal);
  flushSync(() => {
    tools.choose!([], { options, selected: options.tools });
    app.view.onDraftChange("今天有哪些日程");
    app.view.onSkillChange(manual);
  });
  assert.equal(app.view.retryableId, null);
}

test(
  "expired selection blocks plain send until explicit removal; an old installation cannot be substituted",
  { timeout: 4000 },
  async (t) => {
    const app = mount(
      t,
      () => undefined,
      current.id,
      new AbortController().signal,
    );
    const f = calendar();
    await selectCalendar(app, f);
    const old = app.view;
    flushSync(() => f.lease.abort());
    old.onSend();
    app.view.onSend();
    assert.equal(app.view.tools?.plugin, undefined);
    assert.ok(app.view.tools?.pluginExpired);
    assert.ok(app.view.sendDisabled);
    flushSync(() => app.view.tools!.choose!([]));
    assert.equal(app.view.sendDisabled, false);
    const next = calendar();
    await selectCalendar(app, next);
    next.targets[0] = {
      ...next.bound,
      link: { ...next.link, linkId: freshId() },
    };
    app.view.onSend();
    await app.wait(() => !!app.view.tools?.pluginExpired);
    assert.equal(next.reads(), 2);
    assert.equal(app.calls.filter((c) => c.init.method === "POST").length, 0);
  },
);

for (const mode of [
  "allow",
  "deny",
  "blur",
  "unbind",
  "logout",
  "switch",
  "disconnect",
  "malformed",
  "changed",
  "late",
] as const) {
  test(
    "live plugin approval partition and one-shot decision: " + mode,
    { timeout: 5000 },
    async (t) => {
      const f = calendar();
      const { service, name, connectionId, serviceId, origin, hasCredential } =
        f.bound;
      const { linkId, toolId, ref, revision } = f.link;
      const assistantId = freshId(),
        activityId = freshId(),
        callId = freshId();
      const invoke = {
        service,
        name,
        connectionId,
        serviceId,
        origin,
        hasCredential,
        toolId,
        revision,
        callId,
        source: {
          kind: "plugin",
          ref,
          installationId: f.at.installationId,
          revisionId: f.at.expectedRevisionId,
          linkId,
        },
        approvalId: freshId(),
        phase: "invoke",
        expiresAt: new Date(Date.now() + 30000).toISOString(),
        conversationId: current.id,
        assistantId,
        modelId: primary.id,
        modelName: primary.name,
        arguments: {
          from: "2026-12-24T16:00:00Z",
          until: "2026-12-25T16:00:00Z",
        },
      };
      const release = {
        ...invoke,
        approvalId: freshId(),
        phase: "release",
        output: { events: [{ title: "合成事件甲" }] },
      };
      const decision: unknown[] = [];
      let sent = 0;
      let pending: unknown =
        mode === "malformed" ? { ...invoke, output: { secret: true } } : invoke;
      let source!: ReadableStreamDefaultController<UIMessageChunk>;
      let signal: AbortSignal | null | undefined;
      const activity = (status: "pending" | "running" | "completed") =>
        source.enqueue({
          type: "data-activity",
          id: activityId,
          data: {
            kind: "mcp",
            connection: "remote",
            service,
            name,
            status,
            inputCount: 2,
          },
        });
      const directory = new AbortController();
      const delayed = Promise.withResolvers<Response>();
      const app = mount(
        t,
        (url, init) => {
          if (url.pathname.endsWith("/plugin-messages")) {
            sent++;
            const input = JSON.parse(String(init.body));
            assert.deepEqual(input, {
              content: "今天有哪些日程",
              modelId: primary.id,
              clientMessageId: input.clientMessageId,
              skillId: manual.id,
              skillVersion: manual.version,
              pluginSelection: { ...f.at, tools: [f.link] },
            });
            signal = init.signal;
            return createUIMessageStreamResponse({
              stream: new ReadableStream({
                start(c) {
                  source = c;
                  c.enqueue({ type: "start", messageId: assistantId });
                  c.enqueue({ type: "text-start", id: assistantId });
                  c.enqueue({ type: "text-end", id: assistantId });
                  activity("pending");
                },
              }),
            });
          }
          if (url.pathname.endsWith("/v2/approvals")) {
            if (mode === "late") return delayed.promise;
            return ok({ protocolVersion: 2, list: pending ? [pending] : [] });
          }
          if (url.pathname.endsWith("/v2/approvals/decision")) {
            const body = JSON.parse(String(init.body));
            decision.push(body);
            if (body.phase === "invoke" && body.decision === "allow") {
              pending = release;
              activity("running");
            } else pending = undefined;
            return ok(null);
          }
        },
        current.id,
        directory.signal,
      );
      await selectCalendar(app, f);
      app.view.onSend();
      app.view.onSend();
      await app.wait(() =>
        app.calls.some((c) => c.url.pathname.endsWith("/v2/approvals")),
      );
      assert.equal(sent, 1);
      if (mode === "late") {
        f.lease.abort();
        delayed.resolve(ok({ protocolVersion: 2, list: [invoke] }));
      }
      if (mode === "malformed" || mode === "late") {
        await app.wait(() => !app.view.sending);
        assert.equal(app.view.confirmation, undefined);
        assert.deepEqual(decision, []);
        return;
      }
      await app.wait(() => !!app.view.confirmation);
      const first = app.view.confirmation!;
      assert.equal(first.pluginName, "日历甲");
      assert.deepEqual(first.preview, invoke);
      if (mode === "allow") {
        flushSync(() => app.view.onSelectModel(alternate.id));
        assert.deepEqual(selectedModel(app), alternate);
        assert.equal(signal?.aborted, false);
        assert.deepEqual(app.view.confirmation?.preview, invoke);
      }
      assert.ok(Object.isFrozen(first.preview.arguments));
      if (mode === "changed")
        pending = { ...invoke, arguments: { from: "other", until: "other" } };
      first.decide("allow");
      first.decide("allow");
      if (mode === "changed") {
        await app.wait(() => !app.view.sending);
        assert.deepEqual(decision, []);
        return;
      }
      await app.wait(() => app.view.confirmation?.preview.phase === "release");
      const second = app.view.confirmation!;
      assert.deepEqual(second.preview, release);
      assert.ok(
        second.preview.phase === "release" &&
          Object.isFrozen(second.preview.output),
      );
      first.decide("allow");
      assert.deepEqual(decision, [
        {
          approvalId: invoke.approvalId,
          callId,
          phase: "invoke",
          decision: "allow",
        },
      ]);
      if (mode === "blur") window.dispatchEvent(new Event("blur"));
      if (mode === "unbind") f.lease.abort();
      if (mode === "logout") app.switchUser();
      if (mode === "switch") app.render(other.id);
      if (mode === "disconnect") window.dispatchEvent(new Event("offline"));
      if (mode === "allow" || mode === "deny") {
        second.decide(mode);
        second.decide("allow");
        await app.wait(() => decision.length === 2);
        assert.deepEqual(decision[1], {
          approvalId: release.approvalId,
          callId,
          phase: "release",
          decision: mode,
        });
        app.view.onStop();
      }
      await app.wait(() => !app.view.sending);
      second.decide("allow");
      await setImmediate();
      assert.equal(app.view.confirmation, undefined);
      assert.equal(
        decision.length,
        mode === "allow" || mode === "deny" ? 2 : 1,
      );
      assert.equal(signal?.aborted, true);
      assert.ok(
        !app.calls.some(
          (c) =>
            c.url.pathname.includes("/mcp/approvals") ||
            (c.init.method === "POST" && c.url.pathname.endsWith("/messages")),
        ),
      );
      assert.equal(sent, 1);
    },
  );
}

test(
  "binding invalidation clears visible history and search on a GET-only recheck without restoring approval",
  { timeout: 4000 },
  async (t) => {
    const gate = Promise.withResolvers<Response>();
    let revoked = false;
    const app = mount(
      t,
      (url) => {
        if (!revoked) return;
        if (url.pathname.endsWith("/messages")) return gate.promise;
        if (url.pathname.endsWith("/conversations")) return page([]);
      },
      current.id,
      new AbortController().signal,
    );
    await app.wait(() => app.view.messages.length === 1);
    assert.equal(app.view.messages[0].content, answer.content);
    revoked = true;
    const channel = new BroadcastChannel("best:plugins:invalidate");
    t.after(() => channel.close());
    channel.postMessage(null);
    for (let i = 0; i < 50 && app.view.messages.length; i++) await delay(5);
    assert.deepEqual(app.view.messages, []);
    gate.resolve(
      ok({
        list: [{ ...answer, redacted: true, content: "" }],
        nextCursor: null,
      }),
    );
    await app.wait(() => app.view.messages[0]?.redacted === true);
    assert.equal(app.view.retryableId, null);
    assert.equal(app.view.confirmation, undefined);
    assert.deepEqual(app.view.conversations, []);
    app.render(other.id);
    app.render(current.id);
    await app.wait();
    assert.ok(
      app.calls.every(
        ({ url, init }) =>
          init.method === "GET" && !url.pathname.includes("approvals"),
      ),
    );
  },
);

test(
  "model change retires the picker and its previous send callback",
  { timeout: 4000 },
  async (t) => {
    const app = mount(t, () => undefined, null, new AbortController().signal);
    const f = calendar();
    await selectCalendar(app, f);
    const old = app.view;
    flushSync(() => old.onSelectModel(alternate.id));
    old.tools!.choose!([], old.tools!.plugin);
    old.onSend();
    app.view.onSend();
    assert.equal(app.view.tools?.plugin, undefined);
    assert.equal(app.view.tools?.pluginExpired, true);
    assert.equal(app.calls.filter((c) => c.init.method === "POST").length, 0);
  },
);

function turnControlChat(t: TestContext) {
  const history: ChatMessage[] = [];
  const requests: {
    id: string;
    stream: ReadableStreamDefaultController<UIMessageChunk>;
    signal: AbortSignal | null | undefined;
  }[] = [];
  let accepted = true;
  const app = mount(t, (url, init) => {
    if (url.pathname.endsWith("/messages")) {
      if (init.method === "GET")
        return ok({ list: history, nextCursor: null });
      const body = JSON.parse(String(init.body));
      const id = crypto.randomUUID();
      const question = {
        ...answer,
        id: body.clientMessageId,
        role: "user" as const,
        status: "completed" as const,
        parentId: null,
        content: body.content,
        clientMessageId: body.clientMessageId,
      };
      history.push(question, {
        ...answer,
        id,
        role: "assistant",
        parentId: question.id,
        modelId: body.modelId,
        clientMessageId: body.clientMessageId,
        status: "generating",
        content: "",
      });
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(stream) {
            requests.push({
              id,
              stream,
              signal: init.signal,
            });
            stream.enqueue({ type: "start", messageId: id });
            stream.enqueue({ type: "text-start", id });
            stream.enqueue({ type: "text-delta", id, delta: "生成中" });
            init.signal?.addEventListener("abort", () =>
              stream.error(init.signal?.reason),
            );
          },
        }),
      });
    }
  });
  const control = t.mock.method(app.api, "controlCloudTurn", async () => ({
    accepted,
  }));
  return {
    app,
    history,
    requests,
    control,
    setAccepted(value: boolean) {
      accepted = value;
    },
  };
}

test(
  "a plain cloud turn can be backgrounded without replaying, then stopped from history",
  { timeout: 6000 },
  async (t) => {
    const { app, history, requests, control } = turnControlChat(t);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("处理长任务"));
    app.view.onSend();
    await app.wait(() => requests.length === 1 && !!app.view.turnControl);
    assert.equal(app.view.turnControl?.action, "background");
    assert.equal(app.view.turnControl?.pending, false);
    assert.equal(app.view.sending, true);
    assert.equal(requests[0].signal?.aborted, false);
    const historyReadsBefore = app.calls.filter(
      ({ url, init }) =>
        init.method === "GET" && url.pathname.endsWith("/messages"),
    ).length;
    flushSync(() => app.view.turnControl!.run());
    assert.equal(app.view.turnControl?.pending, true);
    await app.wait(
      () =>
        !!app.view.turnControl &&
        app.view.turnControl.action === "stop" &&
        !app.view.sending,
    );
    assert.equal(requests.length, 1);
    assert.equal(control.mock.callCount(), 1);
    const [id, body, options] = control.mock.calls[0].arguments;
    assert.equal(id, current.id);
    assert.deepEqual(body, {
      assistantId: requests[0].id,
      action: "background",
    });
    assert.deepEqual(options, {
      baseUrl: "https://web.test",
      replay: false,
    });
    assert.equal(app.view.messages.at(-1)?.id, requests[0].id);
    assert.equal(app.view.messages.at(-1)?.status, "generating");
    assert.equal(
      app.calls.filter(
        ({ url, init }) =>
          init.method === "GET" && url.pathname.endsWith("/messages"),
      ).length,
      historyReadsBefore + 1,
    );
    assert.equal(requests[0].signal?.aborted, true);
    assert.equal(
      app.calls.filter(
        ({ url, init }) =>
          init.method === "POST" && url.pathname.endsWith("/messages"),
      ).length,
      1,
    );
    flushSync(() => app.view.turnControl!.run());
    await app.wait(
      () => control.mock.callCount() === 2 && !app.view.turnControl?.pending,
    );
    assert.equal(control.mock.callCount(), 2);
    const stop = control.mock.calls[1].arguments;
    assert.deepEqual(stop[0], current.id);
    assert.deepEqual(stop[1], { assistantId: requests[0].id, action: "stop" });
    assert.deepEqual(stop[2], { baseUrl: "https://web.test", replay: false });
    assert.equal(
      app.calls.filter(
        ({ url, init }) =>
          init.method === "POST" && url.pathname.endsWith("/messages"),
      ).length,
      1,
    );
    assert.equal(history.at(-1)?.id, requests[0].id);
  },
);

test(
  "a refused background keeps the current answer streaming and sending",
  { timeout: 6000 },
  async (t) => {
    const { app, requests, control, setAccepted, history } = turnControlChat(t);
    setAccepted(false);
    await app.wait(() => !app.view.sendDisabled);
    flushSync(() => app.view.onDraftChange("不要中断"));
    app.view.onSend();
    await app.wait(() => requests.length === 1 && !!app.view.turnControl);
    assert.equal(app.view.turnControl?.action, "background");
    flushSync(() => app.view.turnControl!.run());
    await app.wait(
      () => control.mock.callCount() === 1 && !app.view.turnControl?.pending,
    );
    assert.equal(control.mock.callCount(), 1);
    assert.equal(requests[0].signal?.aborted, false);
    assert.equal(app.view.sending, true);
    assert.equal(app.view.turnControl?.action, "background");
    assert.match(app.view.error ?? "", /未能将该回答转入后台/);
    assert.equal(
      app.calls.filter(
        ({ url, init }) =>
          init.method === "POST" && url.pathname.endsWith("/messages"),
      ).length,
      1,
    );
    Object.assign(history.at(-1)!, { status: "completed", content: "生成中" });
    requests[0].stream.enqueue({ type: "text-end", id: requests[0].id });
    requests[0].stream.enqueue({ type: "finish", finishReason: "stop" });
    requests[0].stream.close();
    await app.wait(() => !app.view.sending);
    assert.equal(app.view.messages.at(-1)?.id, requests[0].id);
    assert.equal(app.view.messages.at(-1)?.status, "completed");
    assert.equal(
      app.calls.filter(
        ({ url, init }) =>
          init.method === "POST" && url.pathname.endsWith("/messages"),
      ).length,
      1,
    );
  },
);
