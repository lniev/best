/// <reference types="next" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { PluginHostStatus } from "@best/workspace";
import { webPluginHost } from "@/app/(workspace)/chat/web-plugin-host";

const target = {
  userId: 101,
  installationId: "11111111-1111-4111-8111-111111111111",
  version: 2,
  binding: {
    origin: "https://calendar.example.org",
    url: "https://calendar.example.org/month",
    path: "/month",
  },
};

function browser(t: TestContext) {
  const controller = new AbortController();
  const statuses: PluginHostStatus[] = [];
  const globals = {
    location: new URL("https://web.example.net/chat/private"),
    isSecureContext: true,
    window: { SecurityPolicyViolationEvent: class {} },
    HTMLIFrameElement: { prototype: { sandbox: {}, srcdoc: "" } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const settings = {
    NEXT_PUBLIC_PLUGIN_PROTECTED_DOMAINS: "auth.example.com",
    NEXT_PUBLIC_PLUGIN_EMBEDS: JSON.stringify({
      [target.binding.url]: "a".repeat(64),
    }),
  };
  for (const [key, value] of Object.entries(settings)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  t.after(() => controller.abort());
  const options = {
    container: { closest: () => null } as unknown as HTMLElement,
    target,
    signal: controller.signal,
    onStatus: (status: PluginHostStatus) => statuses.push(status),
    onReturn() {},
  };
  return { controller, statuses, options };
}

test("malformed, local, host and shared credential targets never request a page or open externally", async (t) => {
  const { options, statuses } = browser(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected");
  });
  for (const origin of [
    "https://localhost",
    "https://127.0.0.1",
    "https://user@calendar.example.org",
    "http://calendar.example.org",
    "https://web.example.net",
    "https://example.net",
    "https://api.web.example.net",
    "https://auth.example.com",
    "https://sub.auth.example.com",
  ]) {
    const other = {
      ...target,
      binding: { origin, url: origin + "/month", path: "/month" },
    };
    const view = webPluginHost.open({ ...options, target: other });
    assert.equal(statuses.pop(), "blocked");
    assert.equal(
      await webPluginHost.openExternal(other, options.signal),
      false,
    );
    view.close();
  }
  webPluginHost.open({
    ...options,
    target: { ...target, binding: { ...target.binding, path: "/year" } },
  });
  assert.equal(statuses.pop(), "blocked");
  assert.equal(fetch.mock.callCount(), 0);
});

test("an unconfigured public target is unsupported without a request, never auto-opened", async (t) => {
  const { statuses, options } = browser(t);
  delete process.env.NEXT_PUBLIC_PLUGIN_EMBEDS;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected");
  });
  const view = webPluginHost.open(options);
  assert.deepEqual(statuses, ["unsupported"]);
  assert.equal(await webPluginHost.openExternal(target, options.signal), false);
  view.focus();
  view.close();
  view.close();
  assert.equal(fetch.mock.callCount(), 0);
});

test("an expired view never starts loading, switching or abort cancels work and discards late failures", async (t) => {
  const { statuses, options, controller } = browser(t);
  const requests: AbortSignal[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init.signal!);
      throw new Error("late error");
    },
  );
  webPluginHost.open({ ...options, signal: AbortSignal.abort() });
  assert.deepEqual(statuses, []);
  const first = webPluginHost.open(options);
  const second = webPluginHost.open(options);
  assert.equal(requests[0].aborted, true);
  first.close();
  assert.equal(requests[1].aborted, false);
  controller.abort();
  second.close();
  assert.equal(requests[1].aborted, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statuses, ["loading", "loading"]);
});

test("the load deadline terminates a pending request without guessing an embedding refusal", async (t) => {
  const { statuses, options } = browser(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let request: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
    request = init.signal!;
    return new Promise((_, reject) =>
      request!.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  });
  const view = webPluginHost.open(options);
  t.mock.timers.tick(9999);
  assert.deepEqual(statuses, ["loading"]);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statuses, ["loading", "timeout"]);
  assert.equal(request?.aborted, true);
  view.close();
});

test("external handoff consumes one toolbar gesture and fails on a stale target, lost activation or popup refusal", async (t) => {
  const { options } = browser(t);
  delete process.env.NEXT_PUBLIC_PLUGIN_EMBEDS;
  const button = { closest: () => button };
  const activation = { isActive: true };
  const originals = ["document", "Element", "navigator"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  t.after(() => {
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: { hidden: false } },
    Element: {
      configurable: true,
      value: class {
        static [Symbol.hasInstance](value: unknown) {
          return value === button;
        }
      },
    },
    navigator: { configurable: true, value: { userActivation: activation } },
  });
  let listener: ((event: Partial<Event>) => void) | undefined;
  const workspace = {
    addEventListener(_name: string, callback: typeof listener) {
      listener = callback;
    },
    removeEventListener() {
      listener = undefined;
    },
  };
  const container = {
    closest: () => workspace,
    isConnected: true,
    dataset: { obscured: "false" },
  };
  const click = (isTrusted = true) =>
    listener?.({ isTrusted, target: button as unknown as EventTarget });
  const link = { href: "", rel: "", referrerPolicy: "", click: t.mock.fn() };
  const tab = { opener: {}, document: { createElement: () => link } };
  let blocked = true;
  const open = t.mock.fn(() => (blocked ? null : tab));
  Object.assign(window, { open });
  const view = webPluginHost.open({
    ...options,
    container: container as unknown as HTMLElement,
  });
  const send = () => webPluginHost.openExternal(target, options.signal);
  click(false);
  assert.equal(await send(), false);
  click();
  assert.equal(
    await webPluginHost.openExternal({ ...target, version: 3 }, options.signal),
    false,
  );
  assert.equal(await send(), false);
  click();
  activation.isActive = false;
  assert.equal(await send(), false);
  activation.isActive = true;
  click();
  container.dataset.obscured = "true";
  assert.equal(await send(), false);
  container.dataset.obscured = "false";
  click();
  assert.equal(open.mock.callCount(), 0);
  assert.equal(await send(), false);
  blocked = false;
  click();
  assert.equal(await send(), true);
  assert.equal(tab.opener, null);
  assert.equal(link.href, target.binding.url);
  assert.equal(link.rel, "noopener noreferrer");
  assert.equal(link.referrerPolicy, "no-referrer");
  assert.equal(link.click.mock.callCount(), 1);
  assert.equal(await send(), false);
  view.close();
  assert.equal(listener, undefined);
});
