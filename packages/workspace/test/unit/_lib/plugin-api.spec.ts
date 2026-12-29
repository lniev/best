import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parsePluginBinding } from "@best/contracts";
import { createWorkspaceApi } from "../../../src/api";
import { createWorkspaceClients } from "../../../src/clients";
import { createPluginApi } from "../../../src/_lib/plugin-api";

const origin = "https://web.test";
const id = "11111111-1111-4111-8111-111111111111";
const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const binding = parsePluginBinding("https://calendar.example.org/month")!;
const input = {
  operationId,
  name: "日历",
  url: binding.url,
  icon: "calendar",
} as const;
const version = { expectedVersion: 2 };
const change = { operationId, ...version };
const receipt = {
  operationId,
  userId: 101,
  installationId: id,
  catalogVersion: 4,
};
const target = { userId: 101, installationId: id, version: 2, binding };
const data = {
  userId: 101,
  catalogVersion: 4,
  pinsVersion: 2,
  pinnedIds: [id],
  list: [
    {
      installationId: id,
      version: 2,
      name: input.name,
      icon: input.icon,
      enabled: true,
      binding,
    },
  ],
};

function setup(t: TestContext) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL(origin) },
  });
  const { auth, query } = createWorkspaceClients();
  const session = {
    status: "authenticated",
    user: { id: 101, username: "test" },
  } as const;
  t.mock.method(auth, "getSnapshot", () => session);
  const login = new AbortController();
  const request = new AbortController();
  const api = createPluginApi(createWorkspaceApi(auth).api, login.signal);
  t.after(() => {
    login.abort();
    auth.dispose();
    query.clear();
    Reflect.deleteProperty(globalThis, "window");
  });
  return { auth, query, api, login, request, signal: request.signal };
}

function reply(data: unknown) {
  return Response.json({ code: 0, message: "ok", requestId: "test", data });
}

test("all eight generated plugin operations use the current origin once without query history or replay", async (t) => {
  const { api, auth, signal, query, login } = setup(t);
  const pins = {
    operationId,
    expectedPinsVersion: 1,
    pins: [{ installationId: id, ...version }],
  };
  const responses = [
    data,
    receipt,
    { ...receipt, installationId: null },
    receipt,
    receipt,
    receipt,
    target,
    receipt,
  ];
  const transport = t.mock.method(auth, "fetch", async () =>
    reply(responses.shift()),
  );
  assert.deepEqual(await api.listPlugins(signal), data);
  assert.deepEqual(await api.createPlugin(input, signal), receipt);
  assert.equal(
    (await api.replacePluginPins(pins, signal)).installationId,
    null,
  );
  await api.replacePlugin(id, { ...input, ...version }, signal);
  await api.setPluginEnabled(id, { ...change, enabled: true }, signal);
  await api.removePlugin(id, change, signal);
  assert.deepEqual(await api.resolvePlugin(id, version, signal), target);
  assert.deepEqual(await api.getPluginOperation(operationId, signal), receipt);
  const expected = [
    ["GET", ""],
    ["POST", "", input],
    ["PUT", "/pins", pins],
    ["PUT", "/" + id, { ...input, ...version }],
    ["PATCH", "/" + id + "/enabled", { ...change, enabled: true }],
    ["POST", "/" + id + "/remove", change],
    ["POST", "/" + id + "/resolve", version],
    ["GET", "/operations/" + operationId],
  ];
  assert.equal(transport.mock.callCount(), expected.length);
  login.abort();
  for (const [index, call] of transport.mock.calls.entries()) {
    const [url, init] = call.arguments;
    const [method, path, body] = expected[index];
    assert.equal(String(url), origin + "/api/agent/plugins" + path);
    assert.equal(init?.method, method);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.replay, false);
    assert.equal(init?.signal?.aborted, true);
    assert.deepEqual(
      init?.body ? JSON.parse(String(init.body)) : undefined,
      body,
    );
  }
  assert.equal(query.getQueryCache().getAll().length, 0);
  assert.equal(query.getMutationCache().getAll().length, 0);
});

test("invalid path, URL, versions, duplicate pins and prior cancellation never reach auth", async (t) => {
  const { api, auth, signal, request, login } = setup(t);
  const transport = t.mock.method(auth, "fetch", async () => reply(receipt));
  const pin = { installationId: id, ...version };
  await assert.rejects(api.getPluginOperation("../me", signal));
  await assert.rejects(api.removePlugin(id + "/remove", change, signal));
  await assert.rejects(
    api.createPlugin({ ...input, url: "https://a.io/?token" }, signal),
  );
  await assert.rejects(
    api.setPluginEnabled(
      id,
      { ...change, expectedVersion: 0, enabled: true },
      signal,
    ),
  );
  await assert.rejects(
    api.replacePluginPins(
      { operationId, expectedPinsVersion: 1, pins: [pin, pin] },
      signal,
    ),
  );
  request.abort();
  await assert.rejects(api.listPlugins(signal), { name: "AbortError" });
  login.abort();
  await assert.rejects(api.createPlugin(input, new AbortController().signal), {
    name: "AbortError",
  });
  assert.equal(transport.mock.callCount(), 0);
});

test("rejects invalid cross-field responses, unrelated operations and mismatched targets", async (t) => {
  const { api, auth, signal } = setup(t);
  const other = crypto.randomUUID();
  const responses = [
    { ...data, pinnedIds: [other] },
    { ...receipt, installationId: null },
    receipt,
    { ...receipt, installationId: other },
    { ...receipt, operationId: other },
    { ...target, version: 3 },
    { ...target, installationId: other },
    { ...target, binding: { ...binding, path: "/week" } },
  ];
  t.mock.method(auth, "fetch", async () => reply(responses.shift()));
  await assert.rejects(api.listPlugins(signal));
  await assert.rejects(api.createPlugin(input, signal), { kind: "validation" });
  await assert.rejects(
    api.replacePluginPins(
      { operationId, expectedPinsVersion: 1, pins: [] },
      signal,
    ),
    { kind: "validation" },
  );
  await assert.rejects(
    api.replacePlugin(id, { ...input, ...version }, signal),
    { kind: "validation" },
  );
  await assert.rejects(api.getPluginOperation(operationId, signal), {
    kind: "validation",
  });
  for (let i = 0; i < 3; i++)
    await assert.rejects(api.resolvePlugin(id, version, signal));
  assert.equal(responses.length, 0);
});

test("propagates one conflict and discards successful replies after cancellation", async (t) => {
  const { api, auth, signal, request, login } = setup(t);
  const transport = t.mock.method(auth, "fetch", async () =>
    Response.json(
      { code: 10005, message: "资源冲突", requestId: "test", data: null },
      { status: 409 },
    ),
  );
  await assert.rejects(api.removePlugin(id, change, signal), {
    status: 409,
    code: 10005,
  });
  assert.equal(transport.mock.callCount(), 1);
  transport.mock.mockImplementation(async () => {
    request.abort();
    return reply(data);
  });
  await assert.rejects(api.listPlugins(signal), { name: "AbortError" });
  transport.mock.mockImplementation(async () => {
    login.abort();
    return reply(receipt);
  });
  await assert.rejects(api.createPlugin(input, new AbortController().signal), {
    name: "AbortError",
  });
  assert.equal(transport.mock.callCount(), 3);
});

test("mixed catalog, pins, install, upgrade and resources use the generated routes and stay out of caches", async (t) => {
  const { api, auth, signal, query, login } = setup(t);
  const revisionId = crypto.randomUUID();
  const packageDigest = "a".repeat(64);
  const files = [
    { path: "plugin.json", base64: "e30=" },
    { path: "ui/index.html", base64: "YQ==" },
  ];
  const read = { ...version, revisionId, viewId: "main" };
  const upload = {
    operationId,
    source: "directory",
    packageDigest,
    files,
  } as const;
  const install = { ...upload, expectedCatalogVersion: 4 };
  const upgrade = { ...upload, ...version, expectedRevisionId: revisionId };
  const resources = {
    userId: 101,
    installationId: id,
    version: 2,
    revisionId,
    viewId: "main",
    packageDigest,
    files,
  };
  const snapshot = {
    ...data,
    list: [
      ...data.list,
      {
        installationId: crypto.randomUUID(),
        version: 1,
        enabled: false,
        name: "字数",
        icon: null,
        source: "directory",
        packageDigest,
        revisionId,
        pluginId: "count",
        packageVersion: "1.0.0",
        sidebarView: "main",
        openViews: ["main"],
        kind: "app",
        removing: false,
        requestedPermissions: [],
        unsupported: [],
      },
    ],
  };
  const pins = {
    operationId,
    expectedPinsVersion: 2,
    pins: [{ installationId: id, ...version }],
  };
  const responses = [
    snapshot,
    { ...receipt, installationId: null },
    receipt,
    receipt,
    resources,
  ];
  const transport = t.mock.method(auth, "fetch", async () =>
    reply(responses.shift()),
  );
  assert.deepEqual(await api.listPluginCatalog(signal), snapshot);
  await api.replacePluginCatalogPins(pins, signal);
  assert.deepEqual(await api.installPluginPackage(install, signal), receipt);
  assert.deepEqual(
    await api.upgradePluginPackage(id, upgrade, signal),
    receipt,
  );
  assert.deepEqual(await api.readPluginResources(id, read, signal), resources);
  const expected = [
    ["GET", "/catalog"],
    ["PUT", "/catalog/pins", pins],
    ["POST", "/packages", install],
    ["POST", "/" + id + "/upgrade", upgrade],
    ["POST", "/" + id + "/resources", read],
  ];
  login.abort();
  assert.equal(transport.mock.callCount(), 5);
  for (const [index, call] of transport.mock.calls.entries()) {
    const [url, init] = call.arguments;
    const [method, path, body] = expected[index];
    assert.equal(String(url), origin + "/api/agent/plugins" + path);
    assert.equal(init?.method, method);
    assert.equal(init?.replay, false);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.signal?.aborted, true);
    assert.equal(init?.redirect, "error");
    assert.deepEqual(
      init?.body ? JSON.parse(String(init.body)) : undefined,
      body,
    );
  }
  assert.equal(query.getQueryCache().getAll().length, 0);
  assert.equal(query.getMutationCache().getAll().length, 0);
});

test("resource binding, transfer encoding and installation receipts are independently checked", async (t) => {
  const { api, auth, signal } = setup(t);
  const revisionId = crypto.randomUUID();
  const read = { ...version, revisionId, viewId: "main" };
  const files = [
    { path: "plugin.json", base64: "e30=" },
    { path: "ui/index.html", base64: "YQ==" },
  ];
  const body = {
    operationId,
    source: "directory" as const,
    expectedCatalogVersion: 4,
    packageDigest: "1".repeat(64),
    files,
  };
  const result = {
    installationId: id,
    userId: 101,
    version: 2,
    revisionId,
    viewId: "main",
    packageDigest: body.packageDigest,
    files,
  };
  const transport = t.mock.method(auth, "fetch", async () =>
    reply({ ...receipt, installationId: null }),
  );
  await assert.rejects(
    api.installPluginPackage({ ...body, files: [files[0], files[0]] }, signal),
  );
  await assert.rejects(
    api.upgradePluginPackage(
      "../bad",
      {
        operationId,
        source: "directory",
        packageDigest: body.packageDigest,
        files,
        expectedVersion: 2,
        expectedRevisionId: revisionId,
      },
      signal,
    ),
  );
  assert.equal(transport.mock.callCount(), 0);
  await assert.rejects(api.installPluginPackage(body, signal), {
    kind: "validation",
  });
  for (const patch of [
    { viewId: "other" },
    { version: 3 },
    { revisionId: crypto.randomUUID() },
    { installationId: crypto.randomUUID() },
    { files: [files[0], { ...files[1], base64: "YR==" }] },
  ]) {
    transport.mock.mockImplementation(async () =>
      reply({ ...result, ...patch }),
    );
    await assert.rejects(api.readPluginResources(id, read, signal));
  }
  assert.equal(transport.mock.callCount(), 6);
});
