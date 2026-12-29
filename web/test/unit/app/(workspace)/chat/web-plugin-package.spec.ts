import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";
import { validatePluginPackage } from "@best/contracts";
import type { PackageOpen, PluginHostStatus } from "@best/workspace";
import type { PluginTaskPlatform } from "@best/workspace/plugin-task-host";
import { createPackageView } from "@/app/(workspace)/chat/web-plugin-package";
import { webPluginHost } from "@/app/(workspace)/chat/web-plugin-host";

async function bundle(sdk = false) {
  const files = [
    {
      path: "plugin.json",
      bytes: Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          id: "example",
          name: "静态包",
          packageVersion: "1.0.0",
          ...(sdk
            ? {
                sdkMajor: 1,
                hostedOperations: [{ target: "math.squares" }],
                entrypoints: { sidebar: { view: "main" } },
                permissions: [
                  {
                    view: "main",
                    action: "services.call",
                    target: "math.squares",
                  },
                ],
              }
            : {}),
          views: [
            {
              id: "main",
              surface: "workspace",
              kind: "page",
              source: { type: "bundle", path: "ui/index.html" },
            },
          ],
        }),
      ),
    },
    { path: "ui/index.html", bytes: Buffer.from("<p>hello</p>") },
  ];
  const pack = await validatePluginPackage(
    files.map((file) => ({ kind: "file" as const, ...file })),
  );
  const target = {
    userId: 101,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    version: 1,
    viewId: "main",
    packageDigest: pack.digest,
  };
  return {
    target,
    resources: {
      ...target,
      files: files.map(({ path, bytes }) => ({
        path,
        base64: bytes.toString("base64"),
      })),
    },
  };
}

function frame() {
  return Object.assign(new EventTarget(), {
    style: { visibility: "", cssText: "" },
    sandbox: new Set<string>(),
    srcdoc: "",
    contentWindow: {},
    contentDocument: null,
    isConnected: true,
    focus() {},
    load(this: EventTarget) {
      this.dispatchEvent(new Event("load"));
    },
  });
}

// Use the real package validator, projection and status decoder. Only DOM and
// browser delivery are simulated so the two readiness events can be reordered.
async function browser(t: TestContext) {
  const input = await bundle();
  const controller = new AbortController();
  const statuses: PluginHostStatus[] = [];
  const inner = frame();
  const doc = Object.assign(new EventTarget(), {
    URL: "about:srcdoc",
    baseURI: "about:blank",
    body: { append: t.mock.fn() },
    createElement: () => inner,
  });
  const appended = Promise.withResolvers<void>();
  const container = {
    isConnected: true,
    dataset: {},
    append: t.mock.fn(() => appended.resolve()),
  };
  const shell = Object.assign(frame(), {
    parentNode: container,
    remove: t.mock.fn(),
  });
  Object.defineProperty(shell, "contentDocument", { value: doc });
  const globals = {
    isSecureContext: true,
    window: Object.assign(new EventTarget(), {
      SecurityPolicyViolationEvent: class {},
    }),
    document: Object.assign(new EventTarget(), {
      hidden: false,
      createElement: () => shell,
    }),
    navigator: { onLine: true },
    HTMLIFrameElement: { prototype: { sandbox: {}, srcdoc: "" } },
    Worker: class {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.after(() => controller.abort());
  const options: PackageOpen = {
    ...input,
    signal: controller.signal,
    container: container as unknown as HTMLElement,
    onStatus: (status) => statuses.push(status),
    onReturn() {},
  };
  const open = webPluginHost.openPackage;
  assert.ok(open);
  async function mount() {
    const view = open!(options);
    await appended.promise;
    shell.load();
    assert.equal(doc.body.append.mock.callCount(), 1);
    const prefix = inner.srcdoc.match(/best-package:[0-9a-f]{32}:/)?.[0];
    assert.ok(prefix);
    const [receive] = getEventListeners(globals.window, "message");
    function send(status: string, override: Record<string, unknown> = {}) {
      receive({
        data: prefix + status,
        isTrusted: true,
        source: inner.contentWindow,
        origin: "null",
        ports: [],
        ...override,
      });
    }
    return { view, send };
  }
  return {
    open,
    options,
    mount,
    controller,
    inner,
    shell,
    statuses,
    container,
    globals,
    appended,
  };
}

for (const readyFirst of [true, false]) {
  test(`package waits for both events (ready first: ${readyFirst}) and revokes on a late violation`, async (t) => {
    const { mount, shell, inner, statuses, globals } = await browser(t);
    const { send, view } = await mount();
    assert.match(shell.style.cssText, /visibility:hidden/);
    assert.match(shell.srcdoc, /worker-src blob:; img-src data:/);
    assert.match(shell.srcdoc, /frame-src 'none'/);
    assert.deepEqual([...inner.sandbox], ["allow-scripts"]);
    const focus = t.mock.method(inner, "focus");
    view.focus();
    assert.equal(focus.mock.callCount(), 0);
    if (readyFirst) send("ready");
    else inner.load();
    assert.deepEqual(statuses, ["loading"]);
    assert.notEqual(shell.style.visibility, "visible");
    if (readyFirst) inner.load();
    else send("ready");
    send("ready");
    assert.deepEqual(statuses, ["loading", "displayed"]);
    assert.equal(shell.style.visibility, "visible");
    view.focus();
    assert.equal(focus.mock.callCount(), 1);
    send("blocked");
    send("ready");
    view.close();
    assert.deepEqual(statuses, ["loading", "displayed", "blocked"]);
    assert.equal(shell.remove.mock.callCount(), 1);
    assert.equal(getEventListeners(globals.window, "message").length, 0);
  });
}

test("an untrusted source, incorrect instance, origin, port or payload cannot complete startup", async (t) => {
  const { mount, inner, shell, statuses } = await browser(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { send } = await mount();
  inner.load();
  for (const invalid of [
    { source: null },
    { source: {} },
    { isTrusted: false },
    { origin: "https://host.example.org" },
    { ports: [{}] },
    { data: { ready: true } },
    { data: "best-package:wrong:ready" },
  ])
    send("ready", invalid);
  t.mock.timers.tick(9999);
  assert.deepEqual(statuses, ["loading"]);
  t.mock.timers.tick(1);
  send("ready");
  assert.deepEqual(statuses, ["loading", "timeout"]);
  assert.equal(shell.remove.mock.callCount(), 1);
});

test("a second inner load tears down the view even before ready", async (t) => {
  const { mount, inner, statuses, shell } = await browser(t);
  const { send } = await mount();
  inner.load();
  inner.load();
  send("ready");
  assert.deepEqual(statuses, ["loading", "blocked"]);
  assert.equal(shell.remove.mock.callCount(), 1);
});

test("the workspace may revoke an expired lease synchronously before reveal", async (t) => {
  const { options, controller, mount, shell, inner } = await browser(t);
  options.onStatus = (status) => {
    if (status === "displayed") controller.abort();
  };
  const { send } = await mount();
  inner.load();
  send("ready");
  assert.notEqual(shell.style.visibility, "visible");
  assert.equal(shell.remove.mock.callCount(), 1);
});

test("a replaced projection cannot mount late or cancel its successor", async (t) => {
  const {
    open,
    options,
    mount,
    inner,
    shell,
    container,
    controller,
    statuses,
  } = await browser(t);
  const old = open(options);
  const { send } = await mount();
  old.close();
  send("ready");
  inner.load();
  controller.abort();
  send("failed");
  assert.deepEqual(statuses, ["loading", "displayed"]);
  assert.equal(container.append.mock.callCount(), 1);
  assert.equal(shell.remove.mock.callCount(), 1);
});

test("invalid bindings and content fail before creating a frame; missing isolation disables package support", async (t) => {
  const { open, options, container } = await browser(t);
  for (const resources of [
    { ...options.resources, userId: 102 },
    {
      ...options.resources,
      files: options.resources.files.map((f) =>
        f.path.endsWith(".html") ? { ...f, base64: btoa("<p>other</p>") } : f,
      ),
    },
  ]) {
    const status = Promise.withResolvers<PluginHostStatus>();
    open({ ...options, resources, onStatus: status.resolve });
    assert.equal(await status.promise, "blocked");
  }
  assert.equal(container.append.mock.callCount(), 0);
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: undefined,
  });
  assert.equal(webPluginHost.openPackage, undefined);
});

test("ordinary openPackage rejects SDK documents before mounting any script", async (t) => {
  const { options, container, open } = await browser(t);
  const status = Promise.withResolvers<PluginHostStatus>();
  open({ ...options, ...(await bundle(true)), onStatus: status.resolve });
  assert.equal(await status.promise, "blocked");
  assert.equal(container.append.mock.callCount(), 0);
});

for (const offerFirst of [true, false]) {
  test(`SDK requires an exclusive offer, real load and authenticated ready (offer first: ${offerFirst})`, async (t) => {
    const { options, appended, shell, inner, statuses, globals } =
      await browser(t);
    const input = await bundle(true);
    const control = new AbortController();
    const instances = new Map<string, HTMLElement>();
    let platform: PluginTaskPlatform | undefined;
    const attach = t.mock.fn(
      (_runtime: unknown, _link: unknown, source: PluginTaskPlatform) => {
        platform = source;
      },
    );
    const { start } = createPackageView(options, () => {}, {
      ticket: {
        target: input.target,
        signal: control.signal,
        close: () => control.abort(),
        attach,
      },
      current: () => true,
      instances,
      openView: async () => false,
    });
    start(input.target, input.resources);
    await appended.promise;
    shell.load();
    const prefix = inner.srcdoc.match(/best-package:[0-9a-f]{32}:/)?.[0];
    assert.ok(prefix);
    const [receive] = getEventListeners(globals.window, "message");
    const [load] = getEventListeners(inner, "load");
    const port = { close: t.mock.fn() };
    const event = {
      isTrusted: true,
      data: prefix + "offer",
      origin: "null",
      source: inner.contentWindow,
      ports: [port],
    };
    for (const extra of [
      { source: {} },
      { isTrusted: false },
      { origin: "https://example.org" },
      { data: prefix + "ready", ports: [] },
      { ports: [] },
      { ports: [port, port] },
    ])
      receive({ ...event, ...extra });
    inner.load();
    const offer = () => receive(event);
    const loaded = () => load({ isTrusted: true });
    (offerFirst ? offer : loaded)();
    assert.equal(attach.mock.callCount(), 0);
    (offerFirst ? loaded : offer)();
    assert.equal(attach.mock.callCount(), 1);
    assert.deepEqual(statuses, ["loading"]);
    assert.equal(instances.size, 0);
    assert.ok(platform);
    platform.onStatus("ready");
    assert.equal(shell.style.visibility, "visible");
    assert.equal(instances.size, 1);
    if (offerFirst) offer();
    else loaded();
    assert.deepEqual(statuses, ["loading", "displayed", "blocked"]);
    assert.equal(attach.mock.callCount(), 1);
    assert.equal(instances.size, 0);
    assert.equal(control.signal.aborted, true);
    assert.equal(getEventListeners(globals.window, "message").length, 0);
    assert.equal(shell.remove.mock.callCount(), 1);
  });
}
