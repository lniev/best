/// <reference types="vite/client" />
import { expect, it, vi } from "vitest";
import { parsePluginBinding } from "@best/contracts";
import type { PageEvent } from "../../../../src/shared/plugins";
import { desktopPluginHost } from "../../../../src/renderer/src/plugin-host";

it("only sends references to the bridge, cancels stale views and ignores their delayed status", async ({ onTestFinished }) => {
  const container = { isConnected: true } as HTMLElement;
  const target = {
    userId: 101, installationId: crypto.randomUUID(), version: 2,
    binding: parsePluginBinding("https://calendar.example.org/month")!,
  };
  const bridge = {
    open: vi.fn(), close: vi.fn(), focus: vi.fn(), cancel: vi.fn(),
    external: vi.fn(async (_key: string) => true),
  };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const login = new AbortController();
  const onStatus = vi.fn();
  const onReturn = vi.fn();
  const options = { target, container, onStatus, onReturn, signal: login.signal };
  const first = desktopPluginHost.open(options);
  const [key, id, version, user, notify] = bridge.open.mock.calls[0];
  expect([id, version, user]).toEqual([target.installationId, 2, 101]);
  expect(bridge.open).toHaveBeenCalledExactlyOnceWith(key, id, version, user, expect.any(Function));
  first.focus();
  expect(bridge.focus).toHaveBeenCalledExactlyOnceWith(key);
  notify("displayed");
  notify("return");
  expect(onReturn).toHaveBeenCalledOnce();
  const second = desktopPluginHost.open(options);
  first.close();
  notify("expired");
  expect(onStatus).toHaveBeenCalledExactlyOnceWith("displayed");
  expect(bridge.close).toHaveBeenCalledExactlyOnceWith(key);
  const nextKey = bridge.open.mock.calls[1][0];
  expect(await desktopPluginHost.openExternal({ ...target, version: 3 }, login.signal)).toBe(false);
  expect(bridge.external).not.toHaveBeenCalled();
  const handoff = desktopPluginHost.openExternal(target, login.signal);
  login.abort();
  expect(await handoff).toBe(false);
  expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith(nextKey);
  expect(bridge.external).toHaveBeenCalledExactlyOnceWith(nextKey);
  second.close();
  expect(bridge.close).toHaveBeenCalledTimes(2);
  const delayed: (event: PageEvent) => void = bridge.open.mock.calls[1][4];
  delayed("return");
  expect(onReturn).toHaveBeenCalledOnce();
});

it("projects only the six package identifiers and never offers an external handoff", async ({ onTestFinished }) => {
  const container = { isConnected: true } as HTMLElement;
  const bridge = { openPackage: vi.fn(), close: vi.fn(), focus: vi.fn(), external: vi.fn() };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const login = new AbortController();
  const target = {
    userId: 7, installationId: crypto.randomUUID(), version: 2,
    revisionId: crypto.randomUUID(), viewId: "main", packageDigest: "a".repeat(64),
  };
  const resources = { ...target, files: [{ path: "plugin.json", base64: "e30=" }] };
  const onStatus = vi.fn();
  const view = desktopPluginHost.openPackage!({
    container, signal: login.signal, target: resources, resources, onStatus, onReturn: vi.fn(),
  });
  const [key, , notify] = bridge.openPackage.mock.calls[0];
  expect(bridge.openPackage).toHaveBeenCalledExactlyOnceWith(key, target, expect.any(Function));
  view.focus();
  expect(bridge.focus).toHaveBeenCalledExactlyOnceWith(key);
  const binding = parsePluginBinding("https://calendar.example.org/month")!;
  expect(await desktopPluginHost.openExternal({ ...target, binding }, login.signal)).toBe(false);
  expect(bridge.external).not.toHaveBeenCalled();
  login.abort();
  view.close();
  notify("displayed");
  expect(onStatus).not.toHaveBeenCalled();
  expect(bridge.close).toHaveBeenCalledExactlyOnceWith(key);
});

it("keeps a stable desktop mount, sends only six fields and ignores an old callback", ({
  onTestFinished,
}) => {
  const container = { isConnected: true } as HTMLElement;
  const target = {
    userId: 7,
    installationId: crypto.randomUUID(),
    version: 1,
    revisionId: crypto.randomUUID(),
    viewId: "month",
    packageDigest: "b".repeat(64),
  };
  const bridge = {
    openApp: vi.fn(),
    endAppRead: vi.fn(),
    openPackage: vi.fn(),
    close: vi.fn(),
    focus: vi.fn(),
  };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const login = new AbortController();
  const request = {
    container,
    target: { ...target, unexpected: true },
    signal: login.signal,
    current: () => true,
    readSignal: new AbortController().signal,
    endRead: vi.fn(),
    onReturn: vi.fn(),
    onStatus: vi.fn(),
  };
  const mount = desktopPluginHost.appMount!;
  expect(mount).toBe(desktopPluginHost.appMount);
  expect(mount.kind).toBe("electron");
  const first = mount.open(request);
  const [key, , notify] = bridge.openApp.mock.calls[0];
  expect(bridge.openApp).toHaveBeenCalledExactlyOnceWith(key, target, expect.any(Function));
  notify("displayed");
  first.focus();
  const next = mount.open(request);
  first.focus();
  first.close();
  notify("failed");
  expect(request.onStatus).toHaveBeenCalledExactlyOnceWith("displayed");
  expect(bridge.focus).toHaveBeenCalledExactlyOnceWith(key);
  expect(bridge.close).toHaveBeenCalledExactlyOnceWith(key);
  login.abort();
  next.close();
  bridge.openApp.mock.calls[1][2]("return");
  expect(bridge.close).toHaveBeenCalledTimes(2);
  expect(request.onReturn).not.toHaveBeenCalled();
  expect(bridge.openPackage).not.toHaveBeenCalled();
});
it("does not offer the dedicated path without its private preload and never falls back after a rejected open", ({
  onTestFinished,
}) => {
  const container = { isConnected: true } as HTMLElement;
  const target = {
    userId: 7,
    installationId: crypto.randomUUID(),
    version: 1,
    revisionId: crypto.randomUUID(),
    viewId: "month",
    packageDigest: "b".repeat(64),
  };
  const bridge = { openPackage: vi.fn(), close: vi.fn() };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(desktopPluginHost.appMount).toBeUndefined();
  const openApp = vi.fn(() => {
    throw new Error("refused");
  });
  Object.assign(bridge, { openApp, endAppRead: vi.fn() });
  const request = {
    target,
    container,
    signal: new AbortController().signal,
    current: () => false,
    readSignal: new AbortController().signal,
    endRead: vi.fn(),
    onReturn: vi.fn(),
    onStatus: vi.fn(),
  };
  const mount = desktopPluginHost.appMount!;
  mount.open(request);
  expect(openApp).not.toHaveBeenCalled();
  mount.open({ ...request, current: () => true });
  expect(openApp).toHaveBeenCalledOnce();
  expect(request.onStatus.mock.calls).toEqual([["blocked"], ["blocked"]]);
  expect(bridge.openPackage).not.toHaveBeenCalled();
});

it("binds withdrawal to the original key and keeps focus and close separate", ({
  onTestFinished,
}) => {
  const container = { isConnected: true } as HTMLElement;
  const bridge = { openApp: vi.fn(), endAppRead: vi.fn(), focus: vi.fn(), close: vi.fn() };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const target = {
    userId: 7,
    installationId: crypto.randomUUID(),
    version: 1,
    revisionId: crypto.randomUUID(),
    viewId: "month",
    packageDigest: "b".repeat(64),
  };
  const page = new AbortController();
  const first = new AbortController(),
    second = new AbortController();
  const request = {
    container,
    target,
    signal: page.signal,
    readSignal: first.signal,
    endRead: vi.fn(() => first.abort()),
    onStatus: vi.fn(),
    onReturn: vi.fn(),
    current: () => true,
  };
  const mount = desktopPluginHost.appMount!;
  const original = mount.open(request);
  const [id, , notify] = bridge.openApp.mock.calls[0];
  notify("displayed");
  first.abort();
  notify("read-ended");
  expect(bridge.endAppRead).toHaveBeenCalledExactlyOnceWith(id);
  expect(bridge.close).not.toHaveBeenCalled();
  expect(request.endRead).not.toHaveBeenCalled();
  original.focus();
  expect(bridge.focus).toHaveBeenCalledExactlyOnceWith(id);
  const endRead = vi.fn(() => second.abort());
  const next = mount.open({ ...request, readSignal: second.signal, endRead });
  const [newId, , latest] = bridge.openApp.mock.calls[1];
  expect(bridge.close).toHaveBeenCalledExactlyOnceWith(id);
  notify("read-ended");
  expect(endRead).not.toHaveBeenCalled();
  latest("displayed");
  latest("read-ended");
  latest("read-ended");
  expect(endRead).toHaveBeenCalledOnce();
  expect(second.signal.aborted).toBe(true);
  expect(bridge.endAppRead).toHaveBeenCalledOnce();
  expect(request.onReturn).not.toHaveBeenCalled();
  expect(request.onStatus.mock.calls).toEqual([["displayed"], ["displayed"]]);
  page.abort();
  next.close();
  expect(bridge.close.mock.calls).toEqual([[id], [newId]]);
});
it("will not open with an expired read, a partial bridge or an unusable withdrawal path", ({
  onTestFinished,
}) => {
  const container = { isConnected: true } as HTMLElement;
  const bridge = { openApp: vi.fn(), close: vi.fn() };
  vi.stubGlobal("window", { bestPlugins: bridge });
  vi.stubGlobal("document", { querySelector: () => container });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(desktopPluginHost.appMount).toBeUndefined();
  Object.assign(bridge, {
    endAppRead: () => {
      throw new Error();
    },
  });
  const read = new AbortController();
  const request = {
    container,
    target: {
      userId: 7,
      installationId: crypto.randomUUID(),
      version: 1,
      revisionId: crypto.randomUUID(),
      viewId: "month",
      packageDigest: "a".repeat(64),
    },
    signal: new AbortController().signal,
    readSignal: read.signal,
    endRead: vi.fn(),
    current: () => true,
    onStatus: vi.fn(),
    onReturn: vi.fn(),
  };
  const mount = desktopPluginHost.appMount!;
  mount.open({ ...request, readSignal: AbortSignal.abort() });
  expect(bridge.openApp).not.toHaveBeenCalled();
  mount.open(request);
  read.abort();
  expect(bridge.close).toHaveBeenCalledOnce();
  expect(request.onStatus.mock.calls).toEqual([["blocked"], ["expired"]]);
});
