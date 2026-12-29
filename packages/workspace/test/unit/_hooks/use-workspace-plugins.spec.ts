import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { AuthClient, AuthSnapshot } from "@best/auth-client";
import {
  legacyPluginCatalogSnapshot,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
  type StaticPluginInstallation,
} from "@best/contracts";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../src/api";
import type { PackageOpen, PluginHost } from "../../../src/_lib/plugin-host";
import type { AppMount } from "../../../src/_hooks/plugin-app-mount";
import { useWorkspacePlugins } from "../../../src/_hooks/use-workspace-plugins";
import { environment } from "./plugin-workspace.fixture";

test("the mounted workspace hook polls the mixed catalog, revokes other-device changes and drops a previous login", async (t) => {
  const { doc, element, tick, cleared } = environment(t);
  let session: AuthSnapshot = {
    status: "authenticated",
    user: { id: 101, username: "test" },
  };
  let changed!: () => void;
  const item: StaticPluginInstallation = {
    installationId: crypto.randomUUID(),
    version: 1,
    enabled: true,
    icon: null,
    name: "本地计数",
    kind: "app",
    source: "directory",
    pluginId: "count",
    packageVersion: "1.0.0",
    packageDigest: "1".repeat(64),
    revisionId: crypto.randomUUID(),
    sidebarView: "main",
    openViews: ["main"],
    unsupported: [],
    requestedPermissions: [],
    removing: false,
  };
  const chatOnly: StaticPluginInstallation = {
    ...item,
    installationId: crypto.randomUUID(),
    pluginId: "chat-only",
    revisionId: crypto.randomUUID(),
    sidebarView: null,
    openViews: [],
    kind: "chat",
    sdk: {
      sdkMajor: 1,
      chatPanels: ["panel"],
      views: ["panel"],
      taskCards: [],
    },
    requestedPermissions: [
      { view: "panel", action: "services.call", target: "math.squares" },
    ],
  };
  let data: PluginCatalogSnapshot = {
    userId: 101,
    catalogVersion: 1,
    pinsVersion: 1,
    list: [item, chatOnly],
    pinnedIds: [item.installationId],
  };
  const calls: string[] = [];
  const auth: AuthClient = {
    getSnapshot: () => session,
    subscribe(listener) {
      changed = listener;
      return () => {};
    },
    async fetch(url) {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      const resources = {
        userId: 101,
        installationId: item.installationId,
        version: 1,
        viewId: "main",
        revisionId: item.revisionId,
        packageDigest: item.packageDigest,
        files: [
          { path: "plugin.json", base64: "e30=" },
          { path: "ui/index.html", base64: "YQ==" },
        ],
      };
      return Response.json({
        code: 0,
        message: "ok",
        requestId: "test",
        data: path.endsWith("/v2/catalog")
          ? { ...data, protocolVersion: 2 }
          : path.endsWith("/catalog")
            ? data
            : resources,
      });
    },
    async restore() {
      assert.fail();
    },
    async login() {
      assert.fail();
    },
    async logout() {
      assert.fail();
    },
    dispose() {},
  };
  const mounts: PackageOpen[] = [];
  let closed = 0;
  const verified: number[] = [];
  const suspended: number[] = [];
  const closing = Promise.withResolvers<void>();
  let bound!: AbortSignal;
  const host: PluginHost = {
    bindTasks({ signal }) {
      bound = signal;
      return {
        hostedTargets: ["math.squares"],
        async verified(snapshot, stamp) {
          assert.ok(stamp <= Date.now());
          assert.equal("protocolVersion" in snapshot, false);
          verified.push(snapshot.catalogVersion);
          if (snapshot.catalogVersion === 3) return closing.promise;
        },
        suspend() {
          suspended.push(calls.length);
        },
        list: () => [],
        watch: () => () => {},
        cards: async () => [],
        command: async () => assert.fail(),
        readResult: async () => assert.fail(),
        open: () => assert.fail("ordinary page used task host"),
        revoke: () => assert.fail("static change purged tasks"),
        beginUpgrade: async () => assert.fail(),
      };
    },
    open() {
      return assert.fail("URL open");
    },
    async openExternal() {
      return assert.fail("external");
    },
    openPackage(options) {
      mounts.push(options);
      options.onStatus("displayed");
      return {
        focus() {},
        close() {
          closed++;
        },
      };
    },
  };
  let binding: ReturnType<typeof useWorkspacePlugins>;
  const onReturn = () => assert.fail("unexpected return");
  function Observer() {
    binding = useWorkspacePlugins(host, onReturn);
    return null;
  }
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        createElement(
          WorkspaceApiContext.Provider,
          { value: createWorkspaceApi(auth) },
          createElement(Observer),
        ),
      ),
    );
    function current() {
      assert.ok(binding);
      return binding;
    }
    const ref = { installationId: item.installationId, expectedVersion: 1 };
    const actions = current().management;
    assert.equal(actions.packageSupported, true);
    assert.deepEqual(
      actions.data?.list[1],
      chatOnly,
      "the generated client must preserve SDK metadata on a chat-only entry",
    );
    assert.deepEqual(actions.hostedTargets, ["math.squares"]);
    assert.equal(current().ready, true);
    assert.deepEqual(actions.catalogV2, { ...data, protocolVersion: 2 });
    assert.equal(actions.packageIssue, null);
    assert.deepEqual(calls, [
      "/api/agent/plugins/catalog",
      "/api/agent/plugins/v2/catalog",
    ]);
    await act(async () => {
      actions.open(ref, element);
      await current().view.mount(element);
    });
    assert.equal(current().active?.status, "displayed");
    assert.equal(
      calls[2],
      "/api/agent/plugins/" + item.installationId + "/resources",
    );
    data = {
      ...data,
      catalogVersion: 2,
      list: [{ ...item, version: 2, enabled: false }],
    };
    await act(async () => tick());
    assert.equal(mounts[0].signal.aborted, true);
    assert.equal(closed, 1);
    assert.equal(current().active?.status, "expired");
    data = { ...data, catalogVersion: 3, list: [{ ...item, version: 3 }] };
    await act(async () => tick());
    assert.equal(mounts.length, 1);
    await act(async () => {
      current().management.open({ ...ref, expectedVersion: 3 }, element);
      doc.hidden = true;
      doc.dispatchEvent(new Event("visibilitychange"));
      await current().view.mount(element);
    });
    assert.equal(current().active?.status, "expired");
    assert.deepEqual(verified, [1, 2, 3]);
    assert.equal(current().management.catalogV2, null);
    assert.deepEqual(suspended, [7]);
    assert.equal(current().ready, false);
    await act(async () => closing.resolve());
    assert.equal(
      current().ready,
      false,
      "late verification must not revive a hidden workspace",
    );
    const old = current();
    const priorBinding = bound;
    session = { status: "authenticated", user: { id: 101, username: "test" } };
    await act(async () => changed());
    assert.equal(old.signal.aborted, true);
    assert.ok(priorBinding.aborted);
    assert.notEqual(bound, priorBinding);
    assert.equal(bound.aborted, false);
    await actions.refresh();
    assert.equal(await actions.remove(ref), false);
    assert.equal(calls.length, 7);
  } finally {
    await act(async () => root.unmount());
  }
  assert.equal(cleared(), true);
});

test("the React workspace opens a registered sidebar once and scopes P12 to that displayed Web instance", async (t) => {
  const { win, doc, element, provide, tick } = environment(t);
  let focused = true;
  provide(doc, "hasFocus", () => focused);
  provide(globalThis, "HTMLElement", EventTarget);
  provide(
    globalThis,
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const slot = Object.assign(new EventTarget(), {
    hidden: true,
    hasAttribute: (key: string) => key === "data-plugin-app-controls",
  });
  Object.assign(element, {
    isConnected: true,
    dataset: { obscured: "false" },
    parentElement: {
      hasAttribute: (key: string) => key === "data-plugin-workspace",
    },
    hasAttribute: (key: string) => key === "data-plugin-container",
    closest: () => null,
    previousElementSibling: slot,
  });
  const installationId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  const declaration = {
    kind: "remote-read" as const,
    version: 1 as const,
    mcp: [{ id: "work", label: "日历", transport: "remote" as const }],
    tools: [{ id: "days", binding: "work", name: "listEvents" }],
    chatTools: ["days"],
  };
  const catalog: PluginCatalogSnapshotV2 = {
    protocolVersion: 2,
    userId: 101,
    catalogVersion: 3,
    pinsVersion: 1,
    pinnedIds: [installationId],
    list: [
      {
        installationId,
        version: 2,
        revisionId,
        enabled: true,
        source: "directory",
        pluginId: "calendar",
        icon: null,
        removing: false,
        name: "日历",
        kind: "hybrid",
        packageVersion: "1.0.0",
        packageDigest: "a".repeat(64),
        sidebarView: "month",
        openViews: ["month"],
        unsupported: [],
        requestedPermissions: [],
        readDeclaration: declaration,
      },
    ],
  };
  const ref = { installationId, expectedVersion: 2 };
  const at = { ...ref, expectedRevisionId: revisionId };
  const binding = {
    serviceId: crypto.randomUUID(),
    connectionId: crypto.randomUUID(),
    revision: 2,
    transport: "streamable-http",
    status: "available",
  };
  const link = {
    ref: "days",
    linkId: crypto.randomUUID(),
    revision: 2,
    toolId: "mcp.t" + crypto.randomUUID().replaceAll("-", "") + "@1",
  };
  const options = {
    at,
    declaration,
    sidebarView: "month",
    links: [link],
    candidates: [
      {
        connection: {
          ...binding,
          label: "本人日历",
          hasCredential: true,
          enabled: true,
        },
        origin: "https://calendar.example",
        tools: {
          list: [
            {
              ...binding,
              id: link.toolId,
              name: "listEvents",
              effect: "read",
              description: "查看",
            },
          ],
        },
      },
    ],
  };
  let session: AuthSnapshot = {
    status: "authenticated",
    user: { id: 101, username: "test" },
  };
  let changed!: () => void;
  let v2 = true;
  const calls: string[] = [];
  const held = Promise.withResolvers<void>();
  let delayed = false;
  let fetching: AbortSignal | null | undefined;
  const auth: AuthClient = {
    getSnapshot: () => session,
    subscribe(listener) {
      changed = listener;
      return () => {};
    },
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      const ok = (data: unknown) =>
        Response.json({ code: 0, message: "ok", requestId: "test", data });
      if (path === "/api/agent/plugins/catalog")
        return ok(legacyPluginCatalogSnapshot(catalog));
      if (path === "/api/agent/plugins/v2/catalog")
        return v2 ? ok(catalog) : new Response(null, { status: 404 });
      assert.equal(
        path,
        "/api/agent/plugins/v2/" + installationId + "/read/options",
      );
      assert.equal(init?.replay, false);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        expectedVersion: 2,
        expectedRevisionId: revisionId,
      });
      fetching = init?.signal;
      if (delayed) await held.promise;
      return ok(options);
    },
    async restore() {
      assert.fail();
    },
    async login() {
      assert.fail();
    },
    async logout() {
      assert.fail();
    },
    dispose() {},
  };
  type Web = Extract<AppMount, { kind: "web" }>;
  const mounts: Parameters<Web["open"]>[0][] = [];
  let ordinary = 0,
    closed = 0,
    focusedViews = 0;
  const host: PluginHost & { appMount: Web } = {
    open: () => assert.fail(),
    openExternal: async () => assert.fail(),
    openPackage: () => {
      ordinary++;
      return assert.fail();
    },
    appMount: {
      kind: "web",
      open(request) {
        mounts.push(request);
        return {
          close: () => {
            closed++;
          },
          focus: () => {
            focusedViews++;
          },
        };
      },
    },
  };
  let state: ReturnType<typeof useWorkspacePlugins>;
  const onReturn = () => assert.fail("late return");
  function Observer() {
    state = useWorkspacePlugins(host, onReturn);
    return null;
  }
  function current() {
    assert.ok(state);
    return state;
  }
  const root = createRoot(element);
  const owner = new AbortController();
  async function open() {
    slot.hidden = true;
    await act(async () => {
      const { management, view } = current();
      management.open(ref, element);
      management.open(ref, element);
      await Promise.all([view.mount(element), view.mount(element)]);
    });
    const request = mounts.at(-1)!;
    assert.equal(request.slot, slot);
    assert.ok(request.current());
    assert.equal(current().active?.status, "loading");
    await assert.rejects(request.sources(owner.signal));
    await act(async () => request.onStatus("displayed"));
    await assert.rejects(request.sources(owner.signal));
    slot.hidden = false;
    assert.equal(current().active?.status, "displayed");
    return request;
  }
  try {
    await act(async () =>
      root.render(
        createElement(
          WorkspaceApiContext.Provider,
          { value: createWorkspaceApi(auth) },
          createElement(Observer),
        ),
      ),
    );
    const first = await open();
    assert.equal(mounts.length, 1);
    assert.equal(calls.length, 2);
    await act(async () => {
      current().management.open(ref, element);
      first.onStatus("loading");
      tick();
    });
    assert.equal(current().active?.status, "displayed");
    assert.equal(focusedViews, 1);
    assert.equal(mounts.length, 1);
    assert.equal(calls.length, 3);
    const sources = await first.sources(owner.signal);
    assert.deepEqual(sources.at, at);
    assert.deepEqual(sources.tools[0].link, link);
    assert.equal(sources.tools[0].connectionId, binding.connectionId);
    assert.ok(sources.current());
    focused = false;
    await act(async () => {
      win.dispatchEvent(new Event("blur"));
    });
    assert.ok(first.signal.aborted && sources.signal.aborted);
    assert.equal(sources.current(), false);
    assert.equal(closed, 1);
    focused = true;
    await act(async () => {
      win.dispatchEvent(new Event("focus"));
    });
    assert.equal(mounts.length, 1);
    assert.equal(current().active?.status, "expired");
    const second = await open();
    first.onStatus("failed");
    first.onReturn();
    await assert.rejects(first.sources(owner.signal));
    assert.ok(second.current());
    const leased = await second.sources(owner.signal);
    second.endRead();
    second.endRead();
    assert.ok(leased.signal.aborted && !leased.current());
    assert.ok(
      second.current() && !second.signal.aborted && second.readSignal.aborted,
    );
    await assert.rejects(second.sources(owner.signal));
    assert.equal(current().active?.status, "displayed");
    assert.equal(mounts.length, 2);
    v2 = false;
    await act(async () => current().management.refresh());
    assert.equal(current().management.catalogV2, null);
    assert.ok(second.signal.aborted);
    v2 = true;
    await act(async () => current().management.refresh());
    assert.equal(mounts.length, 2);
    const third = await open();
    await assert.rejects(third.sources(AbortSignal.abort()));
    Object.assign(element, { previousElementSibling: null });
    await act(async () => {
      assert.equal(third.current(), false);
    });
    assert.ok(third.signal.aborted);
    await act(async () => {
      current().view.retry();
      await current().view.mount(element);
    });
    assert.equal(current().active?.status, "failed");
    assert.equal(mounts.length, 3);
    Object.assign(element, { previousElementSibling: slot });
    const last = await open();
    delayed = true;
    const late = assert.rejects(last.sources(owner.signal));
    assert.ok(fetching && !fetching.aborted);
    session = { status: "authenticated", user: { id: 102, username: "other" } };
    await act(async () => changed());
    assert.ok(last.signal.aborted && fetching.aborted);
    held.resolve();
    await late;
    assert.equal(closed, 4);
    assert.equal(mounts.length, 4);
    assert.equal(ordinary, 0);
    assert.equal(calls.filter((path) => path.endsWith("/options")).length, 3);
    assert.equal(
      calls.filter((path) => !/\/(options|catalog)$/.test(path)).length,
      0,
    );
  } finally {
    held.resolve();
    await act(async () => root.unmount());
  }
});
