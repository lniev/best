import { randomUUID, type UUID } from "node:crypto";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";
import { validatePluginPackage } from "@best/contracts";
import type { AppControlsPort } from "@best/workspace/plugin-app-controls";
import type { PluginHostStatus } from "@best/workspace";
import {
  createWebAppView,
  type WebAppRequest,
  type WebAppServices,
} from "@/app/(workspace)/chat/web-plugin-app";
import {
  createWebPluginHost,
  sessionPluginHost,
  webPluginHost,
} from "@/app/(workspace)/chat/web-plugin-host";

function fixture(t: TestContext) {
  const win = Object.assign(new EventTarget(), {
    SecurityPolicyViolationEvent: class {},
  });
  Object.assign(win, { top: win });
  let focused = true;
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    hasFocus: () => focused,
  });
  const globals = {
    window: win,
    document: doc,
    isSecureContext: true,
    navigator: { onLine: true, userActivation: { isActive: true } },
    HTMLIFrameElement: class {
      get sandbox() {
        return new Set<string>();
      }
      get srcdoc() {
        return "";
      }
    },
    HTMLElement: class {
      checkVisibility() {
        return true;
      }
    },
    Worker: class {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const slot = Object.assign(new EventTarget(), {
    hidden: true,
  }) as unknown as HTMLElement;
  const container = {
    ownerDocument: doc,
    isConnected: true,
    previousElementSibling: slot,
  } as unknown as HTMLElement;
  const query = new AbortController();
  const scope = new AbortController(),
    generation = new AbortController();
  const target = Object.freeze({
    installationId: crypto.randomUUID(),
    userId: 42,
    version: 7,
    viewId: "month",
    revisionId: crypto.randomUUID(),
    packageDigest: "a".repeat(64),
  });
  const statuses: PluginHostStatus[] = [];
  const request: WebAppRequest = {
    slot,
    container,
    target,
    signal: scope.signal,
    readSignal: query.signal,
    endRead: () => query.abort(),
    current: () => true,
    onStatus: (value) => statuses.push(value),
    onReturn: () => assert.fail(),
    sources: async () => assert.fail(),
  };
  const login: {
    userId: number;
    sessionId: UUID;
    expiresAt: number;
  } = {
    userId: 42,
    sessionId: randomUUID(),
    expiresAt: Date.now() + 60000,
  };
  const response = Promise.withResolvers<Response>();
  const posts: AbortSignal[] = [];
  const capture = t.mock.fn(() => ({
    signal: generation.signal,
    login: () => login,
    post(path: string, init: { signal: AbortSignal }) {
      assert.equal(path, "/api/auth/plugin-app/channel");
      posts.push(init.signal);
      return response.promise;
    },
  }));
  const services: WebAppServices = {
    auth: { createPluginAppAccess: capture },
    mount: () => assert.fail(),
  };
  const release = t.mock.fn();
  const run = (args = request, app = services) => {
    const { view, start } = createWebAppView(args, app, release);
    t.after(view.close);
    start();
    return view;
  };
  return {
    win,
    doc,
    container,
    request,
    scope,
    generation,
    response,
    services,
    run,
    posts,
    release,
    capture,
    statuses,
    login,
    blur() {
      focused = false;
      win.dispatchEvent(new Event("blur"));
    },
  };
}

test("one stable web mount per browser auth, absent without the private capability or top window", (t) => {
  const { services, win } = fixture(t);
  assert.equal(webPluginHost.appMount, undefined);
  assert.equal(sessionPluginHost(undefined, services.mount), webPluginHost);
  const host = sessionPluginHost(services.auth, services.mount);
  assert.equal(host.appMount?.kind, "web");
  assert.equal(sessionPluginHost(services.auth, services.mount), host);
  assert.notEqual(
    sessionPluginHost({ ...services.auth }, services.mount),
    host,
  );
  assert.equal(
    createWebPluginHost(undefined, { ...services, auth: {} }).appMount,
    undefined,
  );
  Object.assign(win, { top: {} });
  assert.equal(createWebPluginHost(undefined, services).appMount, undefined);
});

test("a stale caller cannot displace a loading view or acquire a second access", (t) => {
  const f = fixture(t);
  const app = createWebPluginHost(undefined, f.services).appMount!;
  const view = app.open(f.request);
  t.after(view.close);
  view.focus();
  assert.throws(() => app.open({ ...f.request, current: () => false }));
  assert.throws(() => app.open({ ...f.request, signal: AbortSignal.abort() }));
  assert.equal(f.capture.mock.callCount(), 1);
  assert.deepEqual(f.capture.mock.calls[0].arguments, [f.request.target]);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].aborted, false);
  view.close();
  view.close();
  assert.ok(f.posts[0].aborted);
  assert.deepEqual(f.statuses, []);
});

test("hidden, stale and detached mounts never capture a login", (t) => {
  const f = fixture(t);
  f.run({ ...f.request, current: () => false });
  f.doc.hidden = true;
  f.run();
  f.doc.hidden = false;
  Object.assign(f.container, { isConnected: false });
  f.run();
  assert.equal(f.capture.mock.callCount(), 0);
  assert.deepEqual(f.statuses, ["expired", "expired", "expired"]);
});

test("an unavailable access or expired login cannot downgrade to ordinary resources", async (t) => {
  const f = fixture(t);
  f.run(f.request, {
    ...f.services,
    auth: { createPluginAppAccess: () => null },
  });
  f.login.expiresAt = Date.now() - 1;
  f.run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.posts.length, 0);
  assert.deepEqual(f.statuses, ["expired", "failed"]);
});

for (const cause of [
  "blur",
  "hidden",
  "access",
  "offline",
  "pagehide",
  "read",
  "owner",
  "close",
]) {
  test(
    "loading is synchronously cancelled and late delivery ignored on " + cause,
    async (t) => {
      const f = fixture(t);
      const view = f.run();
      assert.equal(f.posts.length, 1);
      if (cause === "blur") f.blur();
      else if (cause === "hidden") {
        f.doc.hidden = true;
        f.doc.dispatchEvent(new Event("visibilitychange"));
      } else if (cause === "access") f.generation.abort();
      else if (cause === "read") f.request.endRead();
      else if (cause === "owner") f.scope.abort();
      else if (cause === "close") view.close();
      else f.win.dispatchEvent(new Event(cause));
      assert.ok(f.posts[0].aborted);
      assert.equal(getEventListeners(f.win, "blur").length, 0);
      assert.equal(getEventListeners(f.generation.signal, "abort").length, 0);
      f.response.resolve(new Response(null, { status: 403 }));
      await new Promise((resolve) => setImmediate(resolve));
      view.focus();
      view.close();
      assert.deepEqual(
        f.statuses,
        cause === "owner" || cause === "close" ? [] : ["expired"],
      );
      assert.equal(f.posts.length, 1);
      assert.equal(f.release.mock.callCount(), 1);
    },
  );
}

test("an already ended read cannot acquire a login or mount an ordinary page", (t) => {
  const f = fixture(t);
  f.request.endRead();
  f.run();
  assert.equal(f.capture.mock.callCount(), 0);
  assert.deepEqual(f.statuses, ["expired"]);
  assert.equal(f.release.mock.callCount(), 1);
});

// Use the real App12 stream, package projection and Web mount. Only the
// window, control surface and transport are local substitutes.
async function activate(t: TestContext) {
  const f = fixture(t);
  const manifest = {
    schemaVersion: 1,
    id: "calendar",
    name: "Calendar",
    packageVersion: "1.0.0",
    views: [
      {
        id: "month",
        surface: "workspace",
        kind: "page",
        source: { type: "bundle", path: "ui/index.html" },
      },
    ],
    entrypoints: { sidebar: { view: "month" }, chat: { tools: ["days"] } },
    mcp: [{ id: "work", label: "Calendar", transport: "remote" }],
    tools: [{ id: "days", binding: "work", name: "listEvents" }],
  };
  const pack = await validatePluginPackage([
    {
      kind: "file",
      path: "plugin.json",
      bytes: Buffer.from(JSON.stringify(manifest)),
    },
    {
      kind: "file",
      path: "ui/index.html",
      bytes: Buffer.from("<main>Calendar</main>"),
    },
  ]);
  const target = Object.freeze({
    ...f.request.target,
    packageDigest: pack.digest,
  });
  const files = pack.files.map((file) => ({
    path: file.path,
    base64: Buffer.from(file.bytes).toString("base64"),
  }));
  const mounted = Promise.withResolvers<AppControlsPort>();
  const attached = Promise.withResolvers<void>();
  const visible = () => !f.container.inert;
  const body = { append() {} };
  const frame = Object.assign(new EventTarget(), {
    parentNode: body,
    srcdoc: "",
    sandbox: new Set(),
    contentDocument: null,
    contentWindow: {},
    isConnected: true,
    clientWidth: 500,
    clientHeight: 300,
    checkVisibility: visible,
    focus: t.mock.fn(),
  });
  const shell = Object.assign(new EventTarget(), {
    parentNode: f.container,
    style: {},
    remove: t.mock.fn(),
    checkVisibility: visible,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 500, height: 300 }),
    contentDocument: Object.assign(new EventTarget(), {
      URL: "about:srcdoc",
      baseURI: "about:blank",
      body,
      createElement: () => frame,
    }),
  });
  Object.assign(f.doc, {
    createElement: () => shell,
    elementFromPoint: () => shell,
  });
  Object.assign(f.container, {
    dataset: { obscured: "false" },
    append: () => attached.resolve(),
  });
  const { slot } = f.request;
  Object.assign(slot, { checkVisibility: () => !slot.hidden, childNodes: [] });
  const unmount = t.mock.fn();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = t.mock.fn();
  const events: string[] = [];
  const emit = (value: object) =>
    stream.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"));
  const json = (data: unknown) => {
    const requestId = randomUUID();
    return Response.json(
      { data, requestId, code: 0, message: "ok" },
      { headers: { "x-request-id": requestId, "cache-control": "no-store" } },
    );
  };
  const view = f.run(
    {
      ...f.request,
      target,
      onStatus(status) {
        f.statuses.push(status);
        if (status === "displayed") slot.hidden = false;
      },
    },
    {
      auth: {
        createPluginAppAccess: () => ({
          login: () => f.login,
          signal: f.generation.signal,
          async post(path, init) {
            if (path.endsWith("/channel")) {
              events.push("channel");
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    stream = controller;
                    emit({
                      kind: "resource",
                      step: randomUUID(),
                      closeKey: randomUUID(),
                    });
                  },
                  cancel,
                }),
                {
                  headers: {
                    "content-type": "application/x-ndjson",
                    "cache-control": "no-store",
                  },
                },
              );
            }
            if (path.endsWith("/resources")) {
              events.push("resources");
              emit({ kind: "display", challenge: randomUUID() });
              return json({ ...target, files });
            }
            const { kind } = JSON.parse(init.body);
            events.push(kind);
            if (kind === "activate")
              emit({ kind: "ready", step: randomUUID() });
            return json(null);
          },
        }),
      },
      mount(element, port) {
        Object.assign(element, {
          firstElementChild: { checkVisibility: visible },
        });
        mounted.resolve(port);
        return { present: () => assert.fail(), clear() {}, unmount };
      },
    },
  );
  await attached.promise;
  getEventListeners(shell, "load")[0]({ isTrusted: true });
  getEventListeners(frame, "load")[0]({ isTrusted: true });
  const prefix = frame.srcdoc.match(/best-package:[0-9a-f]{32}:/)?.[0];
  assert.ok(prefix);
  getEventListeners(f.win, "message")[0]({
    source: frame.contentWindow,
    origin: "null",
    isTrusted: true,
    ports: [],
    data: prefix + "ready",
  });
  const port = await mounted.promise;
  assert.equal(port.current(), true);
  return { ...f, view, port, events, shell, frame, unmount, cancel, stream };
}

for (const action of ["navigation", "cancel"]) {
  test(
    action +
      " ends just the read and the original page can still focus until revoked",
    async (t) => {
      const f = await activate(t);
      if (action === "navigation") f.request.endRead();
      else f.port.close();
      assert.ok(f.request.readSignal.aborted && f.port.signal.aborted);
      assert.equal(f.port.current(), false);
      assert.equal(f.cancel.mock.callCount(), 1);
      assert.equal(f.unmount.mock.callCount(), 1);
      assert.equal(f.shell.remove.mock.callCount(), 0);
      assert.deepEqual(f.statuses, ["displayed"]);
      f.port.close();
      f.request.endRead();
      f.view.focus();
      assert.equal(f.frame.focus.mock.callCount(), 1);
      f.generation.abort();
      f.view.focus();
      f.view.close();
      assert.equal(f.frame.focus.mock.callCount(), 1);
      assert.equal(f.shell.remove.mock.callCount(), 1);
      assert.deepEqual(f.statuses, ["displayed", "expired"]);
      assert.deepEqual(f.events, ["channel", "resources", "activate", "close"]);
    },
  );
}
test("a lost stream cannot masquerade as a local cancel", async (t) => {
  const f = await activate(t);
  f.stream.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.shell.remove.mock.callCount(), 1);
  assert.equal(f.unmount.mock.callCount(), 1);
  assert.deepEqual(f.statuses, ["displayed", "expired"]);
});

test("synchronous withdrawal during credential capture cannot start a channel", (t) => {
  const f = fixture(t);
  f.run(f.request, {
    ...f.services,
    auth: {
      createPluginAppAccess() {
        f.request.endRead();
        return f.capture();
      },
    },
  });
  assert.equal(f.posts.length, 0);
  assert.deepEqual(f.statuses, ["expired"]);
});

test("window blur after a local stop still revokes the retained page", async (t) => {
  const f = await activate(t);
  f.port.close();
  f.blur();
  assert.equal(f.shell.remove.mock.callCount(), 1);
  assert.deepEqual(f.events, ["channel", "resources", "activate", "close"]);
  assert.deepEqual(f.statuses, ["displayed", "expired"]);
});

test("clearing MCP app data only expires the active account once", (t) => {
  const f = fixture(t);
  const host = createWebPluginHost(undefined, f.services);
  const view = host.appMount!.open(f.request);
  t.after(() => view.close());
  assert.equal(f.posts.length, 1);
  host.clearMcpAppData?.(f.request.target.userId + 1);
  assert.deepEqual(f.statuses, []);
  assert.equal(f.posts.length, 1);
  host.clearMcpAppData?.(f.request.target.userId);
  host.clearMcpAppData?.(f.request.target.userId);
  assert.deepEqual(f.statuses, ["expired"]);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].aborted, true);
});
