import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  legacyPluginCatalogSnapshot,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import type { PluginHost, PluginView } from "../../../src/_lib/plugin-host";
import {
  selectPluginApp,
  type AppMount,
} from "../../../src/_hooks/plugin-app-mount";
import {
  createPluginView,
  type ActivePlugin,
} from "../../../src/_hooks/use-workspace-plugin-view";

const item = {
  installationId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  enabled: true,
  version: 2,
  source: "directory" as const,
  pluginId: "calendar",
  icon: null,
  packageVersion: "1.0.0",
  name: "日历",
  packageDigest: "a".repeat(64),
  kind: "hybrid" as const,
  sidebarView: "month",
  openViews: ["month"],
  removing: false,
  unsupported: [],
  requestedPermissions: [],
  readDeclaration: {
    kind: "remote-read" as const,
    version: 1 as const,
    mcp: [{ id: "work", label: "日历", transport: "remote" as const }],
    tools: [{ id: "days", binding: "work", name: "listEvents" }],
    chatTools: ["days"],
  },
};
const catalog: PluginCatalogSnapshotV2 = {
  protocolVersion: 2,
  userId: 101,
  pinsVersion: 1,
  catalogVersion: 4,
  list: [item],
  pinnedIds: [],
};
const data = legacyPluginCatalogSnapshot(catalog);
const target = {
  userId: 101,
  installationId: item.installationId,
  revisionId: item.revisionId,
  packageDigest: item.packageDigest,
  version: 2,
  viewId: "month",
};
type Request = Parameters<Extract<AppMount, { kind: "electron" }>["open"]>[0];
const empty = { close() {}, focus() {} };

function fixture(t: TestContext) {
  const login = new AbortController();
  const status: (string | undefined)[] = [];
  const requests: Request[] = [];
  const calls: string[] = [];
  const watchers = new Set<() => void>();
  const doc = { hidden: false };
  function provide(object: object, name: string, value: unknown) {
    const before = Object.getOwnPropertyDescriptor(object, name);
    Object.defineProperty(object, name, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(object, name, before);
      else Reflect.deleteProperty(object, name);
    });
  }
  provide(globalThis, "document", doc);
  provide(navigator, "onLine", true);
  provide(
    globalThis,
    "MutationObserver",
    class {
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe() {
        watchers.add(this.callback);
      }
      disconnect() {
        watchers.delete(this.callback);
      }
    },
  );
  const viewport = {
    dataset: { obscured: "false" },
    inert: false,
    hidden: false,
    isConnected: true,
    hasAttribute: (name: string) => name === "data-plugin-container",
    closest: () => null,
    parentElement: {
      hasAttribute: (name: string) => name === "data-plugin-workspace",
      closest: () => null,
    },
    replaceChildren: () => calls.push("clear"),
  };
  const element = viewport as unknown as HTMLElement;
  const state = {
    v1: data as PluginCatalogSnapshot | null,
    v2: catalog as PluginCatalogSnapshotV2 | null,
    allowed: true,
    started: Date.now(),
    active: undefined as ActivePlugin | undefined,
    open: (request: Request): PluginView | Promise<PluginView> => {
      request.onStatus("displayed");
      return {
        focus: () => calls.push("focus"),
        close: () => calls.push("close"),
      };
    },
  };
  const host: PluginHost & { appMount?: AppMount } = {
    open: () => assert.fail(),
    openExternal: async () => assert.fail(),
    openPackage(options) {
      calls.push("ordinary");
      options.onStatus("displayed");
      return empty;
    },
    appMount: {
      kind: "electron",
      open(request) {
        requests.push(request);
        return state.open(request);
      },
    },
  };
  const app = {
    management: () => state.v2,
    sources: async () => assert.fail("renderer requested sources"),
  };
  const view = createPluginView(
    {
      resolvePlugin: async () => assert.fail(),
      readPluginResources: async () => {
        calls.push("resources");
        return { ...target, files: [] };
      },
    },
    host,
    target.userId,
    login.signal,
    {
      app,
      current: () => state.v1,
      canOpen: () => state.allowed,
      verifiedAt: () => state.started,
      refresh: () => calls.push("refresh"),
      conflict: () => calls.push("conflict"),
      onReturn: () => calls.push("return"),
      publish(active) {
        state.active = active;
        status.push(active?.status);
      },
    },
  );
  const open = () =>
    view.open(
      { installationId: item.installationId, expectedVersion: 2 },
      element,
    );
  const mount = () => view.mount(element);
  t.after(() => login.abort());
  return {
    app,
    host,
    state,
    view,
    open,
    mount,
    doc,
    viewport,
    watchers,
    requests,
    calls,
    status,
  };
}

test("only the matching reviewed V2 projection of the V1 sidebar can choose the app mount", (t) => {
  const { host, state, app } = fixture(t);
  const eligible = () => selectPluginApp(host, app, state.v1, target);
  assert.ok(eligible());
  for (const patch of [
    { installationId: crypto.randomUUID() },
    { version: 3 },
    { revisionId: crypto.randomUUID() },
    { packageDigest: "b".repeat(64) },
    { pluginId: "other" },
    { packageVersion: "1.0.1" },
    { enabled: false },
    { removing: true },
    { sidebarView: "day", openViews: ["day"] },
    { openViews: [] },
    { readDeclaration: undefined },
    { readDeclaration: { ...item.readDeclaration, tools: [] } },
    {
      sdk: {
        sdkMajor: 1 as const,
        views: ["month"],
        chatPanels: [],
        taskCards: [],
      },
    },
  ]) {
    state.v2 = { ...catalog, list: [{ ...item, ...patch }] };
    assert.equal(eligible(), undefined);
  }
  state.v2 = { ...catalog, userId: 102 };
  assert.equal(eligible(), undefined);
  state.v2 = { ...catalog, catalogVersion: 5 };
  assert.equal(eligible(), undefined);
  state.v2 = catalog;
  state.v1 = { ...data, userId: 102 };
  assert.equal(eligible(), undefined);
  state.v1 = { ...data, list: [] };
  assert.equal(eligible(), undefined);
});

test("V2 cannot open a missing, changed, disabled, or wrong user's V1 view", async (t) => {
  const { state, open, mount, requests, calls } = fixture(t);
  for (const v1 of [
    null,
    { ...data, userId: 102 },
    { ...data, list: [] },
    { ...data, list: [{ ...item, version: 3 }] },
    { ...data, list: [{ ...item, enabled: false }] },
  ]) {
    state.v1 = v1;
    open();
    await mount();
  }
  state.v1 = data;
  state.allowed = false;
  open();
  await mount();
  assert.deepEqual(calls, Array(6).fill("conflict"));
  assert.equal(requests.length, 0);
});

test("late registration and absent platform leave an ordinary V1 page isolated until explicit reopen", async (t) => {
  const { state, host, open, view, mount, requests, calls } = fixture(t);
  state.v2 = null;
  open();
  state.v2 = catalog;
  open();
  await mount();
  view.invalidateApp();
  assert.equal(state.active?.status, "displayed");
  view.close();
  const dedicated = host.appMount;
  delete host.appMount;
  open();
  host.appMount = dedicated;
  await mount();
  assert.deepEqual(calls, [
    "resources",
    "ordinary",
    "clear",
    "resources",
    "ordinary",
  ]);
  assert.equal(requests.length, 0);
  view.retry();
  view.retry();
  await mount();
  assert.equal(requests.length, 1);
});

test("Electron receives only one frozen V1 target plus local lifecycle callbacks, with no tools or resources", async (t) => {
  const { open, mount, requests, calls, status, view, watchers, viewport } =
    fixture(t);
  open();
  open();
  await Promise.all([mount(), mount()]);
  open();
  assert.deepEqual(status, ["loading", "displayed"]);
  assert.deepEqual(calls, ["focus"]);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.deepEqual(Object.keys(request).sort(), [
    "container",
    "current",
    "endRead",
    "onReturn",
    "onStatus",
    "readSignal",
    "signal",
    "target",
  ]);
  assert.ok(Object.isFrozen(request.target));
  assert.deepEqual(request.target, target);
  assert.ok(request.current());
  viewport.dataset.obscured = "true";
  watchers.forEach((check) => check());
  assert.ok(request.signal.aborted);
  assert.equal(watchers.size, 0);
  assert.deepEqual(calls, ["focus", "close", "clear"]);
  viewport.dataset.obscured = "false";
  view.verified(data, Date.now());
  await mount();
  assert.equal(requests.length, 1);
  assert.equal(status.at(-1), "expired");
});

test("losing the catalog, adapter or right to open before mount fails closed without a resource read", async (t) => {
  const { open, mount, host, state, requests, calls, status } = fixture(t);
  open();
  state.v2 = null;
  await mount();
  state.v2 = catalog;
  open();
  state.allowed = false;
  await mount();
  state.allowed = true;
  open();
  delete host.appMount;
  await mount();
  assert.deepEqual(status, [
    "loading",
    "expired",
    "loading",
    "expired",
    "loading",
    "expired",
  ]);
  assert.equal(requests.length, 0);
  assert.deepEqual(calls, ["clear", "clear", "clear"]);
});

test("dedicated failure never opens an ordinary page, late completion only closes its own view", async (t) => {
  const { open, mount, view, state, requests, calls, status } = fixture(t);
  const accept = state.open;
  state.open = async () => {
    throw new Error("refused");
  };
  open();
  await mount();
  assert.equal(status.at(-1), "failed");
  const pending = Promise.withResolvers<PluginView>();
  state.open = () => pending.promise;
  view.retry();
  const first = mount();
  view.close();
  assert.ok(requests[1].signal.aborted);
  state.open = accept;
  open();
  await mount();
  requests[1].onReturn();
  requests[1].onStatus("blocked");
  pending.resolve({ close: () => calls.push("late close"), focus() {} });
  await first;
  assert.ok(requests[2].current());
  assert.equal(status.at(-1), "displayed");
  requests[2].onStatus("blocked");
  assert.ok(requests[2].signal.aborted);
  assert.deepEqual(calls, ["clear", "clear", "late close", "close", "clear"]);
});

test("an old deadline, removed viewport, or hidden workspace cannot be renewed by callbacks", async (t) => {
  const { open, mount, view, state, doc, requests, status, viewport } =
    fixture(t);
  let now = state.started;
  t.mock.method(Date, "now", () => now);
  open();
  await mount();
  now += 14999;
  requests[0].onStatus("displayed");
  now++;
  assert.equal(requests[0].current(), false);
  assert.equal(status.at(-1), "expired");
  state.started = now;
  open();
  await mount();
  viewport.isConnected = false;
  assert.equal(requests[1].current(), false);
  viewport.isConnected = true;
  open();
  await mount();
  doc.hidden = true;
  view.verified(data, now);
  assert.ok(requests[2].signal.aborted);
  doc.hidden = false;
  await mount();
  assert.equal(requests.length, 3);
});

test("the original target cannot survive a changed V1 row even if the catalog reference is reused", async (t) => {
  const { open, mount, state, requests, calls } = fixture(t);
  state.v1 = structuredClone(data);
  open();
  await mount();
  const row = state.v1.list[0];
  assert.ok("source" in row);
  row.packageDigest = "b".repeat(64);
  assert.equal(requests[0].current(), false);
  assert.ok(requests[0].signal.aborted);
  assert.deepEqual(calls, ["close", "clear"]);
});

test("a leave prompt cancels the read before cover and only restores the same page on continue", async (t) => {
  const { open, mount, requests, view, viewport, watchers, calls, status } =
    fixture(t);
  open();
  await mount();
  const [page] = requests;
  let cleared = 0;
  page.readSignal.addEventListener("abort", () => {
    assert.equal(viewport.dataset.obscured, "false");
    cleared++;
  });
  const resume = view.prepareLeave();
  assert.ok(page.readSignal.aborted && page.current());
  viewport.dataset.obscured = "true";
  viewport.inert = true;
  watchers.forEach((check) => check());
  assert.ok(page.current() && !page.signal.aborted);
  viewport.inert = false;
  viewport.dataset.obscured = "false";
  resume();
  resume();
  await mount();
  assert.deepEqual(calls, ["focus"]);
  assert.equal(cleared, 1);
  assert.equal(requests.length, 1);
  assert.ok(page.current() && page.readSignal.aborted);
  assert.equal(status.at(-1), "displayed");
  view.prepareLeave();
  view.close();
  assert.equal(cleared, 1);
  assert.ok(page.signal.aborted);
  assert.deepEqual(calls, ["focus", "close", "clear"]);
});

test("cover cannot renew a lease or mask a revoked installation, account or real viewport loss", async (t) => {
  const { open, mount, view, viewport, state, requests, doc, calls } =
    fixture(t);
  let now = state.started;
  t.mock.method(Date, "now", () => now);
  for (const lose of [
    () => {
      state.allowed = false;
    },
    () => {
      state.v1 = { ...data, userId: 202 };
    },
    () => {
      viewport.isConnected = false;
    },
    () => {
      doc.hidden = true;
    },
    () => {
      now += 15000;
    },
  ]) {
    state.started = now;
    state.v1 = data;
    state.allowed = true;
    viewport.isConnected = true;
    viewport.dataset.obscured = "false";
    viewport.inert = false;
    doc.hidden = false;
    open();
    await mount();
    const page = requests.at(-1)!;
    const resume = view.prepareLeave();
    viewport.dataset.obscured = "true";
    viewport.inert = true;
    assert.ok(page.current());
    lose();
    assert.equal(page.current(), false);
    assert.ok(page.signal.aborted && page.readSignal.aborted);
    resume();
    assert.equal(state.active?.status, "expired");
  }
  assert.equal(requests.length, 5);
  assert.equal(calls.filter((call) => call === "close").length, 5);
  assert.ok(!calls.includes("focus") && !calls.includes("resources"));
});

test("a delayed old read close or continue callback cannot retire or refocus another instance", async (t) => {
  const { open, mount, view, requests, calls } = fixture(t);
  open();
  await mount();
  const resume = view.prepareLeave();
  view.close();
  open();
  await mount();
  requests[0].endRead();
  requests[0].onStatus("expired");
  resume();
  assert.ok(requests[1].current() && !requests[1].readSignal.aborted);
  assert.deepEqual(calls, ["close", "clear"]);
  requests[1].endRead();
  assert.ok(requests[1].current() && requests[1].readSignal.aborted);
  view.invalidateApp();
  assert.ok(requests[1].signal.aborted);
});

test("an unactivated app cannot survive a modal or a premature read termination", async (t) => {
  const { open, mount, view, state, requests, calls } = fixture(t);
  state.open = () => empty;
  open();
  await mount();
  const resume = view.prepareLeave();
  requests[0].onStatus("displayed");
  resume();
  assert.equal(state.active?.status, "expired");
  assert.ok(requests[0].signal.aborted);
  open();
  await mount();
  requests[1].endRead();
  assert.ok(requests[1].signal.aborted);
  assert.equal(state.active?.status, "failed");
  assert.deepEqual(calls, ["clear", "clear"]);
});

test("a retired query does not allow unrelated obscuring or partial navigation cover", async (t) => {
  const { open, mount, view, requests, viewport, calls } = fixture(t);
  open();
  await mount();
  requests[0].endRead();
  viewport.inert = true;
  viewport.dataset.obscured = "true";
  assert.equal(requests[0].current(), false);
  viewport.dataset.obscured = "false";
  viewport.inert = false;
  open();
  await mount();
  view.prepareLeave();
  viewport.dataset.obscured = "true";
  assert.equal(requests[1].current(), false);
  assert.deepEqual(calls, ["close", "clear", "close", "clear"]);
});
