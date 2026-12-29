import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createApiClient, HttpError } from "@best/api-client";
import {
  createGeneratedApi,
  type ListPluginCatalog200,
} from "@best/api-client/generated";
import {
  ErrorCode,
  pluginCatalogSnapshotSchema,
  type PluginCatalogSnapshot,
  type StaticPluginInstallation,
} from "@best/contracts";

function directory(pluginId: string): StaticPluginInstallation {
  return {
    installationId: randomUUID(),
    version: 1,
    name: pluginId,
    enabled: true,
    icon: null,
    source: "directory",
    revisionId: randomUUID(),
    pluginId,
    packageVersion: "1.0.0",
    packageDigest: "a".repeat(64),
    kind: "app",
    sidebarView: "main",
    openViews: ["main"],
    requestedPermissions: [],
    unsupported: [],
    removing: false,
  };
}

function catalog(): PluginCatalogSnapshot {
  const target = "math.squares";
  const site = {
    installationId: randomUUID(),
    version: 1,
    name: "网站",
    enabled: true,
    icon: null,
    binding: {
      url: "https://example.com/",
      origin: "https://example.com",
      path: "/",
    },
  };
  const app: StaticPluginInstallation = {
    ...directory("app"),
    requestedPermissions: [{ view: "main", action: "services.call", target }],
    sdk: { sdkMajor: 1, views: ["main"], chatPanels: [], taskCards: [] },
  };
  const hybrid: StaticPluginInstallation = {
    ...directory("hybrid"),
    kind: "hybrid",
    requestedPermissions: [
      { view: "panel", action: "services.call", target },
      { view: "panel", action: "tasks.observe", target },
      { view: "progress", action: "views.open", target: "panel" },
    ],
    sdk: {
      sdkMajor: 1,
      views: ["panel"],
      chatPanels: ["panel"],
      taskCards: [{ target, view: "progress", openView: "panel" }],
    },
  };
  const chat: StaticPluginInstallation = {
    ...directory("chat"),
    kind: "chat",
    sidebarView: null,
    openViews: [],
    requestedPermissions: hybrid.requestedPermissions,
    sdk: hybrid.sdk,
  };
  return pluginCatalogSnapshotSchema.parse({
    userId: 1,
    catalogVersion: 5,
    pinsVersion: 2,
    list: [site, directory("static"), app, hybrid, chat],
    pinnedIds: [site.installationId, hybrid.installationId],
  });
}

test("the generated catalog preserves SDK projections beside website and static entries", async () => {
  const data = catalog();
  const wire: ListPluginCatalog200 = {
    code: 0,
    message: "成功",
    requestId: randomUUID(),
    data,
  };
  const api = createGeneratedApi(
    createApiClient({
      fetch: async (url, init) => {
        assert.equal(String(url), "/api/agent/plugins/catalog");
        assert.equal(init?.method, "GET");
        assert.equal(init?.body, undefined);
        return Response.json(wire);
      },
    }),
  );
  const result: PluginCatalogSnapshot = await api.listPluginCatalog({
    signal: new AbortController().signal,
    replay: false,
  });
  assert.deepEqual(result, data);
  assert.deepEqual(pluginCatalogSnapshotSchema.parse(result), data);
});

test("a malformed SDK projection rejects the whole generated catalog", async () => {
  const data = catalog();
  const item = data.list.find(
    (entry) => "kind" in entry && entry.kind === "chat",
  );
  assert.ok(item && "sdk" in item && item.sdk);
  const requestId = randomUUID();
  for (const sdk of [
    { ...item.sdk, sdkMajor: 2 },
    { ...item.sdk, views: [] },
    { ...item.sdk, taskCards: [{ ...item.sdk.taskCards[0], target: "other" }] },
  ]) {
    const list = data.list.map((row) =>
      row === item ? { ...item, sdk } : row,
    );
    const api = createGeneratedApi(
      createApiClient({
        fetch: async () =>
          Response.json({
            code: 0,
            message: "成功",
            requestId,
            data: { ...data, list },
          }),
      }),
    );
    await assert.rejects(api.listPluginCatalog(), {
      kind: "validation",
      requestId,
    });
  }
});

test("catalog authentication and permission failures keep the original HTTP error", async () => {
  for (const [status, code, message] of [
    [401, ErrorCode.UNAUTHORIZED, "未提供登录凭证"],
    [403, ErrorCode.FORBIDDEN, "无操作权限"],
  ] as const) {
    const requestId = randomUUID();
    const api = createGeneratedApi(
      createApiClient({
        fetch: async () =>
          Response.json({ code, message, requestId, data: null }, { status }),
      }),
    );
    await assert.rejects(
      api.listPluginCatalog(),
      (error) =>
        error instanceof HttpError &&
        error.status === status &&
        error.code === code &&
        error.message === message &&
        error.requestId === requestId,
    );
  }
});
