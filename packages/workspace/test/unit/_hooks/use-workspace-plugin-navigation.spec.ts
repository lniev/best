import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { AuthClient, AuthSnapshot } from "@best/auth-client";
import {
  legacyPluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../src/api";
import type { PluginHost } from "../../../src/_lib/plugin-host";
import type { AppMount } from "../../../src/_hooks/plugin-app-mount";
import { usePluginNavigation } from "../../../src/_hooks/use-workspace-plugin-navigation";
import { environment } from "./plugin-workspace.fixture";

test("navigation retires reads before covering, ignores earlier decisions and never leaves on behalf of another login", async (t) => {
  const { doc, element, provide } = environment(t);
  provide(
    globalThis,
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const panel = {
    hasAttribute: (key: string) => key === "data-plugin-workspace",
    closest: () => null,
  };
  Object.assign(element, {
    parentElement: panel,
    isConnected: true,
    hasAttribute: (key: string) => key === "data-plugin-container",
    closest: () => (element.inert ? element : null),
    focus() {
      Object.assign(doc, { activeElement: element });
    },
  });
  element.dataset.obscured = "false";
  const installationId = crypto.randomUUID();
  const v2: PluginCatalogSnapshotV2 = {
    protocolVersion: 2,
    userId: 101,
    catalogVersion: 1,
    pinsVersion: 1,
    pinnedIds: [],
    list: [
      {
        installationId,
        revisionId: crypto.randomUUID(),
        version: 1,
        enabled: true,
        removing: false,
        icon: null,
        name: "应用",
        kind: "hybrid",
        source: "directory",
        pluginId: "test",
        packageVersion: "1.0.0",
        packageDigest: "1".repeat(64),
        sidebarView: "main",
        openViews: ["main"],
        unsupported: [],
        requestedPermissions: [],
        readDeclaration: {
          kind: "remote-read",
          version: 1,
          mcp: [{ id: "service", label: "示例", transport: "remote" }],
          tools: [{ id: "lookup", binding: "service", name: "lookup" }],
          chatTools: ["lookup"],
        },
      },
    ],
  };
  const events: string[] = [];
  let session: AuthSnapshot = {
    status: "authenticated",
    user: { id: 101, username: "test" },
  };
  let change!: () => void;
  const auth: AuthClient = {
    subscribe(listener) {
      change = listener;
      return () => {};
    },
    getSnapshot: () => session,
    async fetch(url) {
      const path = new URL(String(url)).pathname;
      assert.ok(path.endsWith("/catalog"));
      return Response.json({
        code: 0,
        requestId: "test",
        message: "ok",
        data: path.endsWith("/v2/catalog")
          ? v2
          : legacyPluginCatalogSnapshot(v2),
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
  const host: PluginHost & { appMount: AppMount } = {
    open() {
      return assert.fail();
    },
    openPackage() {
      return assert.fail();
    },
    async openExternal() {
      return assert.fail();
    },
    appMount: {
      kind: "electron",
      open(request) {
        events.push("open");
        request.readSignal.addEventListener("abort", () =>
          events.push("retire"),
        );
        request.onStatus("displayed");
        return {
          focus() {
            events.push("focus");
          },
          close() {
            events.push("close");
          },
        };
      },
    },
  };
  const workspace = {
    chat: { messages: [] },
    view: "skills",
    selectView: (view: string) => events.push(view),
  } as unknown as Parameters<typeof usePluginNavigation>[0];
  let nav!: ReturnType<typeof usePluginNavigation>;
  function Probe() {
    nav = usePluginNavigation(workspace, host);
    return null;
  }
  const root = createRoot(element);
  async function open() {
    await act(async () => {
      nav.management!.open({ installationId, expectedVersion: 1 }, element);
      await nav.view!.mount(element);
    });
    assert.equal(nav.active?.status, "displayed");
  }
  try {
    await act(async () =>
      root.render(
        createElement(
          WorkspaceApiContext.Provider,
          { value: createWorkspaceApi(auth) },
          createElement(Probe),
        ),
      ),
    );
    await open();
    await act(async () => {
      nav.back();
      nav.back();
    });
    assert.deepEqual(events, ["open", "retire"]);
    const old = nav;
    assert.ok(nav.leave);
    await act(async () => {
      nav.cancel();
      old.confirm();
    });
    assert.deepEqual(events, ["open", "retire", "focus"]);
    assert.equal(nav.leave, undefined);
    await act(async () => nav.back());
    await act(async () => old.confirm());
    assert.ok(nav.leave);
    await act(async () => {
      nav.confirm();
      nav.confirm();
    });
    assert.deepEqual(events, ["open", "retire", "focus", "close", "skills"]);
    await open();
    await act(async () => nav.back());
    const previous = nav;
    session = { status: "anonymous", user: null };
    await act(async () => change());
    await act(async () => previous.confirm());
    assert.equal(nav.leave, undefined);
    assert.deepEqual(events, [
      "open",
      "retire",
      "focus",
      "close",
      "skills",
      "open",
      "retire",
      "close",
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});
