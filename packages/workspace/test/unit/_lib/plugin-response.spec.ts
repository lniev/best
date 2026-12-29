import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApiError, createApiClient } from "@best/api-client";
import { SessionError } from "@best/auth-client";
import {
  createGeneratedApi,
  ListPluginReadOptionsSchema200Response,
  BindPluginReadToolSchema200Response,
  ListMcpApprovalsV2Schema200Response,
} from "@best/api-client/generated";
import { withPluginResponses } from "../../../src/_lib/plugin-response";
import {
  ErrorCode,
  legacyPluginCatalogSnapshot,
  parsePluginBinding,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import { createWorkspaceApi } from "../../../src/api";
import { createWorkspaceClients } from "../../../src/clients";
import {
  createPluginApi,
  pluginUpgradeConflict,
} from "../../../src/_lib/plugin-api";
import { createPluginCatalog } from "../../../src/_hooks/use-workspace-plugin-catalog";

const origin = "https://workspace.test";
const sid = crypto.randomUUID();
const exp = Math.floor(Date.now() / 1000) + 900;
function fixtureToken(userId: number) {
  const claims = JSON.stringify({ sid, exp, sub: String(userId) });
  return "header." + Buffer.from(claims).toString("base64url") + ".test";
}
const prefix = origin + "/api/agent/plugins";
const id = crypto.randomUUID();
const operationId = crypto.randomUUID();
const revisionId = crypto.randomUUID();
const receipt = {
  userId: 101,
  catalogVersion: 3,
  installationId: id,
  operationId,
};
const upload = {
  operationId,
  source: "directory" as const,
  packageDigest: "b".repeat(64),
  files: [
    { path: "plugin.json", base64: "e30=" },
    { path: "ui/index.html", base64: "YQ==" },
  ],
};
const install = {
  ...upload,
  expectedCatalogVersion: 2,
  readSupport: "remote-read-v1" as const,
};
const upgrade = {
  ...upload,
  expectedVersion: 2,
  expectedRevisionId: revisionId,
};
const confirmed = { ...upgrade, readSupport: "remote-read-v1" as const };
const web = {
  installationId: crypto.randomUUID(),
  version: 1,
  enabled: true,
  icon: null,
  name: "网址",
  binding: parsePluginBinding("https://calendar.example.org/month")!,
};
const declaration = {
  kind: "remote-read" as const,
  version: 1 as const,
  mcp: [{ id: "calendar", label: "日历", transport: "remote" as const }],
  tools: [{ id: "listEvents", name: "listEvents", binding: "calendar" }],
  chatTools: ["listEvents"],
};
const directory = {
  installationId: id,
  revisionId,
  version: 2,
  source: "directory" as const,
  icon: null,
  enabled: false,
  removing: false,
  name: "月历",
  pluginId: "calendar",
  packageVersion: "1.0.0",
  packageDigest: upload.packageDigest,
  kind: "hybrid" as const,
  sidebarView: "month",
  openViews: ["month"],
  requestedPermissions: [],
  unsupported: [],
};
const grant = {
  view: "month",
  action: "services.call",
  target: "math.squares",
};
const app = {
  ...directory,
  installationId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  pluginId: "squares",
  kind: "app" as const,
  requestedPermissions: [grant],
  sdk: {
    sdkMajor: 1 as const,
    views: ["month"],
    chatPanels: [],
    taskCards: [],
  },
};
const v2: PluginCatalogSnapshotV2 = {
  protocolVersion: 2,
  userId: 101,
  catalogVersion: 3,
  pinsVersion: 2,
  pinnedIds: [web.installationId],
  list: [web, app, { ...directory, readDeclaration: declaration }],
};
const v1 = legacyPluginCatalogSnapshot(v2);
const envelope = (data: unknown) => ({
  code: 0,
  message: "ok",
  requestId: "trace",
  data,
});
const ok = (data: unknown) => Response.json(envelope(data));

// Only the browser facilities and final network boundary are synthetic.
// Exercise the actual session, generated methods, API transport and parsers.
async function setup(t: TestContext) {
  let marker: string | null = null;
  const value = Object.assign(new EventTarget(), {
    location: new URL(origin),
    isSecureContext: true,
    localStorage: {
      getItem: () => marker,
      setItem: (_key: string, next: string) => {
        marker = next;
      },
    },
    navigator: {
      locks: { request: (_key: string, run: () => Promise<void>) => run() },
    },
  });
  Object.assign(value, { top: value });
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  const { auth, query } = createWorkspaceClients();
  const login = new AbortController();
  const requests: Request[] = [];
  const replies: Response[] = [];
  let userId = 101;
  const network = t.mock.method(
    globalThis,
    "fetch",
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(url, init);
      if (
        req.url === origin + "/api/auth/refresh" ||
        req.url === origin + "/api/auth/login"
      )
        return ok({
          user: { id: userId, username: "test" },
          tokenType: "Bearer",
          expiresIn: 900,
          accessToken: fixtureToken(userId),
        });
      requests.push(req);
      const response = replies.shift();
      assert.ok(response, "unexpected request");
      return response;
    },
  );
  t.after(() => {
    login.abort();
    auth.dispose();
    Reflect.deleteProperty(globalThis, "window");
    assert.equal(query.getQueryCache().getAll().length, 0);
    assert.equal(query.getMutationCache().getAll().length, 0);
    query.clear();
    assert.equal(replies.length, 0);
  });
  await auth.restore();
  const generated = createWorkspaceApi(auth).api;
  return {
    auth,
    api: createPluginApi(generated, login.signal),
    generated,
    login,
    requests,
    replies,
    network,
    signal: new AbortController().signal,
    async switchLogin(next: number) {
      userId = next;
      await auth.login({ username: "test", password: "fixture" });
    },
  };
}

test("keeps management declarations out of legacy opening and invalidates the previous grant on a wrong protocol", async (t) => {
  const { api, login, signal, replies, requests } = await setup(t);
  let verified = 0,
    invalidations = 0;
  const catalog = createPluginCatalog(api, 101, login.signal, {
    publish() {},
    notify() {},
    revoke() {},
    verified() {
      verified++;
    },
    invalidate() {
      invalidations++;
    },
  });
  replies.push(ok(v1), ok(v2), ok({ ...v1, protocolVersion: 2 }), ok(v2));
  await catalog.refresh();
  assert.deepEqual(catalog.current(), v1);
  assert.deepEqual(await api.listPluginCatalogV2(signal), v2);
  assert.deepEqual(catalog.current(), v1);
  await catalog.refresh();
  assert.equal(catalog.current(), null);
  assert.equal(catalog.authorized(), null);
  assert.deepEqual(await api.listPluginCatalogV2(signal), v2);
  assert.equal(catalog.authorized(), null);
  assert.equal(verified, 1);
  assert.equal(invalidations, 1);
  assert.deepEqual(
    requests.map((r) => r.url),
    ["/catalog", "/v2/catalog", "/catalog", "/v2/catalog"].map(
      (x) => prefix + x,
    ),
  );
});

test("preserves a sidebar host.call grant across both catalogs and rejects undeclared operations", async (t) => {
  const { api, signal, replies } = await setup(t);
  const row = (target: string) => ({
    ...directory,
    sdk: app.sdk,
    requestedPermissions: [{ view: "month", action: "host.call", target }],
    readDeclaration: declaration,
  });
  const mixed = { ...v2, list: [web, row("files.read")] };
  const legacy = legacyPluginCatalogSnapshot(mixed);
  replies.push(
    ok(mixed),
    ok(legacy),
    ok({ ...v2, list: [web, row("terminal.input")] }),
  );
  assert.deepEqual(await api.listPluginCatalogV2(signal), mixed);
  assert.deepEqual(await api.listPluginCatalog(signal), legacy);
  await assert.rejects(api.listPluginCatalogV2(signal), { kind: "validation" });
});

test("checks original envelopes, protocols and recursive attributes before generated stripping", async (t) => {
  const { api, generated, signal, replies, requests } = await setup(t);
  const invalid = { kind: "validation", requestId: "trace" };
  const row = (item: unknown) => ({ ...v1, list: [web, item] });
  const both = [
    { ...v1, userId: 202 },
    { ...v1, grants: [] },
    { ...v1, list: [{ ...web, binding: { ...web.binding, scope: "owner" } }] },
    { ...v1, list: [{ ...web, ...directory }] },
    row({ ...app, sdk: { ...app.sdk, capability: true } }),
    row({ ...app, requestedPermissions: [{ ...grant, allow: true }] }),
    row({
      ...app,
      requestedPermissions: [{ ...grant, action: "services.write" }],
    }),
    row({
      ...directory,
      requestedPermissions: [{ ...grant, action: "unknown" }],
    }),
    row({ ...directory, unsupported: ["future"] }),
    row({ ...directory, kind: "future" }),
    row({ ...directory, source: "local" }),
    row({ ...directory, enabled: true, removing: true }),
    { ...v1, pinnedIds: [id, id] },
  ];
  for (const data of both) {
    replies.push(ok(data), ok({ ...data, protocolVersion: 2 }));
    await assert.rejects(api.listPluginCatalog(signal), invalid);
    await assert.rejects(api.listPluginCatalogV2(signal), invalid);
  }
  for (const data of [
    v2,
    { ...v1, protocolVersion: 2 },
    row({ ...directory, readDeclaration: declaration }),
  ]) {
    replies.push(ok(data));
    await assert.rejects(generated.listPluginCatalog(), invalid);
  }
  for (const readDeclaration of [
    { ...declaration, granted: true },
    {
      ...declaration,
      mcp: [{ ...declaration.mcp[0], origin: "https://example.org" }],
    },
    { ...declaration, tools: [{ ...declaration.tools[0], allowed: true }] },
    { ...declaration, chatTools: ["other"] },
    { ...declaration, mcp: [{ ...declaration.mcp[0], transport: "stdio" }] },
  ]) {
    replies.push(
      ok({ ...row({ ...directory, readDeclaration }), protocolVersion: 2 }),
    );
    await assert.rejects(generated.listPluginCatalogV2(), invalid);
  }
  for (const data of [
    v1,
    { ...v2, protocolVersion: "2" },
    { ...v2, protocolVersion: 3 },
    null,
    {},
  ]) {
    replies.push(ok(data));
    await assert.rejects(api.listPluginCatalogV2(signal), invalid);
  }
  for (const [data, read] of [
    [v1, api.listPluginCatalog],
    [v2, api.listPluginCatalogV2],
  ] as const) {
    const wire = envelope(data);
    replies.push(
      Response.json({ ...wire, other: true }),
      Response.json({ ...wire, code: "0" }),
      Response.json({ ...wire, requestId: "" }),
      Response.json(wire, { status: 201 }),
      new Response(JSON.stringify(wire)),
      new Response("{", { headers: { "content-type": "application/json" } }),
    );
    for (let i = 0; i < 5; i++)
      await assert.rejects(read(signal), { kind: "validation" });
    await assert.rejects(read(signal), { kind: "parse" });
  }
  assert.equal(requests.length, 2 * both.length + 3 + 5 + 5 + 12);
});

test("sends each confirmed protocol exactly once and reads the receipt separately from V2 management", async (t) => {
  const { api, replies, requests, signal, network } = await setup(t);
  const next = { ...confirmed, operationId: crypto.randomUUID() };
  const remove = {
    ...confirmed,
    operationId: crypto.randomUUID(),
    readSupport: "none-v1" as const,
  };
  const upgraded = {
    ...receipt,
    operationId: next.operationId,
    catalogVersion: 4,
  };
  const removed = {
    ...receipt,
    operationId: remove.operationId,
    catalogVersion: 5,
  };
  replies.push(ok(receipt), ok(receipt), ok(v2), ok(upgraded), ok(removed));
  assert.deepEqual(await api.installPluginPackageV2(install, signal), receipt);
  assert.deepEqual(await api.getPluginOperation(operationId, signal), receipt);
  assert.deepEqual(await api.listPluginCatalogV2(signal), v2);
  assert.deepEqual(
    await api.upgradePluginPackageV2(id, next, signal),
    upgraded,
  );
  assert.deepEqual(
    await api.upgradePluginPackageV2(id, remove, signal),
    removed,
  );
  const routes = [
    "/v2/packages",
    "/operations/" + operationId,
    "/v2/catalog",
    "/v2/" + id + "/upgrade",
    "/v2/" + id + "/upgrade",
  ];
  const bodies = [install, null, null, next, remove];
  assert.deepEqual(
    requests.map((r) => r.url),
    routes.map((x) => prefix + x),
  );
  assert.equal(network.mock.callCount(), 1 + routes.length);
  for (const [i, req] of requests.entries()) {
    assert.equal(
      req.headers.get("authorization"),
      "Bearer " + fixtureToken(101),
    );
    assert.equal(req.redirect, "error");
    assert.equal(req.cache, "no-store");
    assert.equal(req.mode, "same-origin");
    assert.equal(req.method, bodies[i] ? "POST" : "GET");
    if (!bodies[i]) assert.equal(req.body, null);
    else {
      assert.equal(req.headers.get("content-type"), "application/json");
      assert.deepEqual(await req.json(), bodies[i]);
    }
  }
  assert.equal("renewPluginTaskLease" in api, false);
  assert.equal("describePluginAppRead" in api, false);
});

test("rejects mixed DTOs before sending and rejects unrelated, extra or cross-user receipts", async (t) => {
  const { api, signal, requests, replies } = await setup(t);
  const invalid = { kind: "validation" };
  const extra = { ...install, userId: 101 };
  await assert.rejects(api.installPluginPackageV2(extra, signal), invalid);
  await assert.rejects(api.installPluginPackage(install, signal), invalid);
  await assert.rejects(
    api.upgradePluginPackage(id, confirmed, signal),
    invalid,
  );
  await assert.rejects(
    api.upgradePluginPackageV2(id + "/upgrade", confirmed, signal),
    invalid,
  );
  await assert.rejects(
    api.installPluginPackageV2(
      { ...install, readSupport: "none-v1" } as unknown as typeof install,
      signal,
    ),
    invalid,
  );
  await assert.rejects(
    api.upgradePluginPackageV2(id, upgrade as typeof confirmed, signal),
    invalid,
  );
  assert.equal(requests.length, 0);
  for (const patch of [
    { userId: 202 },
    { operationId: crypto.randomUUID() },
    { installationId: null },
    { readDeclaration: declaration },
  ]) {
    replies.push(ok({ ...receipt, ...patch }));
    await assert.rejects(api.installPluginPackageV2(install, signal), invalid);
  }
  replies.push(
    ok({ ...receipt, installationId: crypto.randomUUID() }),
    ok({ ...receipt, userId: 202 }),
  );
  await assert.rejects(
    api.upgradePluginPackageV2(id, confirmed, signal),
    invalid,
  );
  await assert.rejects(api.getPluginOperation(operationId, signal), invalid);
  assert.equal(requests.length, 6);
});

test("classifies only upgrade HTTP conflicts, strips error bodies and never retries either version", async (t) => {
  const { api, signal, requests, replies, network } = await setup(t);
  const secret = "PRIVATE-SERVER-TEXT";
  const cases = [
    [409, ErrorCode.PLUGIN_TASK_BUSY, "busy"],
    [409, ErrorCode.CONFLICT, "conflict"],
    [409, ErrorCode.INTERNAL_ERROR, undefined],
    [403, ErrorCode.PLUGIN_TASK_BUSY, undefined],
    [401, ErrorCode.TOKEN_EXPIRED, undefined],
    [503, ErrorCode.INTERNAL_ERROR, undefined],
    [200, ErrorCode.PLUGIN_TASK_BUSY, undefined],
  ] as const;
  for (const [status, code, expected] of cases) {
    for (const send of [
      () => api.upgradePluginPackage(id, upgrade, signal),
      () => api.upgradePluginPackageV2(id, confirmed, signal),
    ]) {
      replies.push(
        Response.json(
          {
            code,
            message: secret,
            data: null,
            requestId: "trace",
            errors: [{ field: "body", message: secret }],
          },
          { status },
        ),
      );
      await assert.rejects(send(), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.kind, status === 200 ? "business" : "http");
        assert.equal(error.status, status);
        assert.equal(error.requestId, "trace");
        assert.equal(error.code, code);
        assert.equal(pluginUpgradeConflict(error), expected);
        assert.doesNotMatch(
          String(error) + JSON.stringify(error),
          /PRIVATE-SERVER-TEXT/,
        );
        return true;
      });
    }
  }
  replies.push(
    Response.json(
      { code: 40001, message: secret, data: secret, requestId: "trace" },
      { status: 409 },
    ),
    new Response(secret, {
      status: 503,
      headers: { "x-request-id": "header" },
    }),
  );
  await assert.rejects(api.upgradePluginPackageV2(id, confirmed, signal), {
    status: 409,
    code: undefined,
  });
  await assert.rejects(api.listPluginCatalogV2(signal), {
    status: 503,
    requestId: "header",
    code: undefined,
  });
  assert.equal(requests.length, cases.length * 2 + 2);
  assert.equal(network.mock.callCount(), requests.length + 1);
});

test("aborts before dispatch, while reading, and across a fresh login even with the same user ID", async (t) => {
  const { api, login, signal, replies, requests, generated, switchLogin } =
    await setup(t);
  await assert.rejects(
    api.installPluginPackageV2(install, AbortSignal.abort()),
    { name: "AbortError" },
  );
  assert.equal(requests.length, 0);
  for (const action of ["cancel", "login", "switch"]) {
    const controller = new AbortController();
    const body = new TransformStream<Uint8Array, Uint8Array>();
    replies.push(
      new Response(body.readable, {
        headers: { "content-type": "application/json" },
      }),
    );
    const writer = body.writable.getWriter();
    const bound =
      action === "switch" ? createPluginApi(generated, signal) : api;
    const pending =
      action === "cancel"
        ? bound.installPluginPackageV2(install, controller.signal)
        : bound.listPluginCatalogV2(signal);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify(envelope(action === "cancel" ? receipt : v2)),
      ),
    );
    if (action === "cancel") controller.abort();
    else if (action === "login") login.abort();
    else await switchLogin(202);
    assert.equal(requests.at(-1)?.signal.aborted, true);
    await writer.close();
    await rejected;
  }
  await assert.rejects(api.listPluginCatalog(signal), { name: "AbortError" });
  const old = createPluginApi(generated, signal);
  await switchLogin(202);
  await assert.rejects(old.installPluginPackageV2(install, signal), {
    name: "AbortError",
  });
  const next = createPluginApi(generated, signal);
  await switchLogin(101);
  await assert.rejects(next.listPluginCatalogV2(signal), {
    name: "AbortError",
  });
  assert.equal(requests.length, 3);
  const fresh = createPluginApi(generated, signal);
  replies.push(ok(v2));
  assert.deepEqual(await fresh.listPluginCatalogV2(signal), v2);
});

test("keeps the original catalog and upload timeouts without a fallback request", async (t) => {
  const { api, signal, requests, replies } = await setup(t);
  const waits: number[] = [];
  let deadline: AbortController;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    waits.push(ms);
    deadline = new AbortController();
    return deadline.signal;
  });
  for (const send of [
    () => api.listPluginCatalog(signal),
    () => api.listPluginCatalogV2(signal),
    () => api.installPluginPackageV2(install, signal),
    () => api.upgradePluginPackageV2(id, confirmed, signal),
  ]) {
    replies.push(ok(v2));
    const pending = send();
    deadline!.abort(new DOMException("expired", "TimeoutError"));
    await assert.rejects(pending, { kind: "timeout" });
  }
  assert.deepEqual(waits, [10000, 10000, 45000, 45000]);
  assert.equal(requests.length, 4);
});

const target = { expectedVersion: 2, expectedRevisionId: revisionId };
const at = { ...target, installationId: id };
const binding = {
  connectionId: crypto.randomUUID(),
  serviceId: crypto.randomUUID(),
  revision: 5,
};
const toolId = "mcp.t00000000000040008000000000000001@2";
const link = {
  ref: "listEvents",
  linkId: crypto.randomUUID(),
  toolId,
  revision: binding.revision,
};
const pick = {
  ref: link.ref,
  connectionId: binding.connectionId,
  expectedRevision: binding.revision,
  toolId,
  expectedLinkId: null,
};
const connection = {
  ...binding,
  label: "日历",
  transport: "streamable-http",
  status: "available",
  enabled: true,
  hasCredential: true,
};
const tool = {
  ...binding,
  id: toolId,
  description: "查询日历",
  name: link.ref,
  effect: "read",
  transport: "streamable-http",
  status: "available",
};
const candidate = {
  connection,
  origin: "https://calendar.example",
  tools: { list: [tool] },
};
const options = {
  at,
  sidebarView: "month",
  declaration,
  candidates: [candidate],
  links: [link],
};

test("posts three exact operations through the authenticated generated client, once each", async (t) => {
  const { api, signal, replies, requests, network } = await setup(t);
  const bind = { ...target, pick },
    unbind = { ...target, linkId: link.linkId };
  replies.push(ok(options), ok(link), ok(null));
  assert.deepEqual(
    await api.listPluginReadOptions(id, target, signal),
    options,
  );
  assert.deepEqual(await api.bindPluginReadTool(id, bind, signal), link);
  assert.equal(await api.unbindPluginReadTool(id, unbind, signal), null);
  for (const [i, req] of requests.entries()) {
    assert.equal(
      req.url,
      prefix + "/v2/" + id + "/read/" + ["options", "bind", "unbind"][i],
    );
    assert.equal(req.method, "POST");
    assert.equal(
      req.headers.get("authorization"),
      "Bearer " + fixtureToken(101),
    );
    assert.equal(req.cache, "no-store");
    assert.equal(req.redirect, "error");
    assert.deepEqual(await req.json(), [target, bind, unbind][i]);
  }
  const extra = { ...pick, origin: candidate.origin };
  const invalid = { kind: "validation" };
  await assert.rejects(
    api.bindPluginReadTool(id, { ...target, pick: extra }, signal),
    invalid,
  );
  await assert.rejects(
    api.listPluginReadOptions("../other", target, signal),
    invalid,
  );
  await assert.rejects(
    api.unbindPluginReadTool(id, unbind, AbortSignal.abort()),
    { name: "AbortError" },
  );
  assert.equal(requests.length, 3);
  replies.push(
    Response.json(
      {
        code: ErrorCode.TOKEN_EXPIRED,
        message: "PRIVATE",
        requestId: "trace",
        data: null,
      },
      { status: 401 },
    ),
  );
  await assert.rejects(api.bindPluginReadTool(id, bind, signal), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.requestId, "trace");
    assert.equal(err.status, 401);
    assert.doesNotMatch(JSON.stringify(err) + String(err), /PRIVATE/);
    return true;
  });
  assert.equal(network.mock.callCount(), 5);
});

test("checks raw binding envelopes and the exact installation, revision, ref and selected tool", async (t) => {
  const { api, signal, replies, requests } = await setup(t);
  const invalid = { kind: "validation" };
  for (const data of [
    { ...options, at: { ...at, installationId: crypto.randomUUID() } },
    { ...options, at: { ...at, expectedRevisionId: crypto.randomUUID() } },
    {
      ...options,
      candidates: [
        { ...candidate, connection: { ...connection, token: "private" } },
      ],
    },
    {
      ...options,
      candidates: [
        { ...candidate, tools: { list: [{ ...tool, argument: {} }] } },
      ],
    },
    { ...options, links: [{ ...link, granted: true }] },
    { ...options, links: [{ ...link, revision: 4 }] },
    {
      ...options,
      links: [],
      candidates: [
        { ...candidate, tools: { list: [{ ...tool, effect: "write" }] } },
      ],
    },
  ]) {
    replies.push(ok(data));
    await assert.rejects(
      api.listPluginReadOptions(id, target, signal),
      invalid,
    );
  }
  for (const data of [
    { ...link, output: {} },
    { ...link, ref: "other" },
    { ...link, revision: 8 },
  ]) {
    replies.push(ok(data));
    await assert.rejects(
      api.bindPluginReadTool(id, { ...target, pick }, signal),
      invalid,
    );
  }
  replies.push(Response.json({ ...envelope(null), extra: true }), ok(false));
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      api.unbindPluginReadTool(id, { ...target, linkId: link.linkId }, signal),
      invalid,
    );
  assert.equal(requests.length, 12);
});

test("validates G11 recursive fields, invoke and release before Orval can discard wire keys", async (t) => {
  const { generated, auth, network, replies, requests } = await setup(t);
  const requestId = crypto.randomUUID(),
    callId = crypto.randomUUID(),
    approvalId = crypto.randomUUID();
  const viewId = "month",
    expiresAt = new Date().toISOString();
  const describe = { ...target, link, viewId };
  // Application reads require their dedicated host. Verify that the normal
  // client refuses them, then exercise only the response parser on fixtures.
  await assert.rejects(
    generated.describePluginAppRead(id, describe),
    SessionError,
  );
  assert.equal(requests.length, 0);
  const appParser = createGeneratedApi({
    apiFetch: withPluginResponses(
      createApiClient({ fetch: network }).apiFetch,
      auth,
    ),
  });
  const input = {
    at,
    link,
    viewId,
    requestId,
    expiresAt,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        groups: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: { active: { type: "boolean" } },
          },
        },
      },
    },
  };
  const malformed = {
    ...input,
    inputSchema: {
      ...input.inputSchema,
      properties: { groups: { type: "array", items: { type: "script" } } },
    },
  };
  const source = {
    kind: "plugin",
    installationId: id,
    revisionId,
    linkId: link.linkId,
    ref: link.ref,
  };
  const approval = {
    ...binding,
    toolId,
    callId,
    approvalId,
    expiresAt,
    source,
    phase: "invoke",
    name: tool.name,
    origin: candidate.origin,
    service: connection.label,
    hasCredential: true,
    arguments: {},
  };
  const app = { ...approval, viewId, requestId };
  const chat = {
    ...approval,
    modelId: crypto.randomUUID(),
    modelName: "合成模型",
    assistantId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
  };
  const decide = {
    callId,
    approvalId,
    phase: "invoke" as const,
    decision: "deny" as const,
  };
  const output = { events: [] };
  const invoke = { protocolVersion: 2, list: [chat] };
  const release = {
    protocolVersion: 2,
    list: [{ ...chat, phase: "release", output }],
  };
  const invalid = { kind: "validation", requestId: "trace" };
  replies.push(
    ok(malformed),
    ok(input),
    ok({ ...input, at: { ...at, installationId: crypto.randomUUID() } }),
  );
  await assert.rejects(appParser.describePluginAppRead(id, describe), invalid);
  assert.deepEqual(await appParser.describePluginAppRead(id, describe), input);
  await assert.rejects(appParser.describePluginAppRead(id, describe), invalid);
  replies.push(
    ok({ ...app, output }),
    ok({ ...app, source: { ...source, installationId: crypto.randomUUID() } }),
    ok(app),
  );
  const prepare = () =>
    appParser.preparePluginAppRead(id, { requestId, args: {} });
  await assert.rejects(prepare(), invalid);
  await assert.rejects(prepare(), invalid);
  assert.deepEqual(await prepare(), app);
  replies.push(
    ok(null),
    ok({ requestId, callId, output, token: "secret" }),
    ok({ requestId, callId, output }),
  );
  assert.equal(
    await appParser.decidePluginAppRead(id, { ...decide, requestId }),
    null,
  );
  const allow = () =>
    appParser.decidePluginAppRead(id, {
      ...decide,
      decision: "allow",
      requestId,
    });
  await assert.rejects(allow(), invalid);
  assert.deepEqual(await allow(), { requestId, callId, output });
  replies.push(
    ok({ ...invoke, list: [{ ...chat, output }] }),
    ok({ ...invoke, list: [chat, chat] }),
    ok(invoke),
    ok(release),
  );
  await assert.rejects(generated.listMcpApprovalsV2(), invalid);
  await assert.rejects(generated.listMcpApprovalsV2(), invalid);
  assert.deepEqual(await generated.listMcpApprovalsV2(), invoke);
  assert.deepEqual(await generated.listMcpApprovalsV2(), release);
  replies.push(Response.json({ ...envelope(null), output }), ok(null));
  await assert.rejects(generated.decideMcpApprovalV2(decide), invalid);
  assert.equal(await generated.decideMcpApprovalV2(decide), null);
  assert.equal(requests.length, 15);
});

test("refuses swapped operations, invalid paths and methods before transport", async (t) => {
  const { auth } = await setup(t);
  const fetch = withPluginResponses(
    async () => assert.fail("unexpected transport"),
    auth,
  );
  const route = "/api/agent/plugins/v2/" + id + "/read/";
  for (const [path, method, schema] of [
    [route + "options", "POST", BindPluginReadToolSchema200Response],
    [route + "bind", "POST", ListPluginReadOptionsSchema200Response],
    [route + "options?x=1", "POST", ListPluginReadOptionsSchema200Response],
    [route + "options", "GET", ListPluginReadOptionsSchema200Response],
    [route + "app/input", "POST", ListMcpApprovalsV2Schema200Response],
    ["/api/agent/mcp/approvals", "GET", ListMcpApprovalsV2Schema200Response],
    [
      "/api/agent/mcp/v2/approvals",
      "GET",
      ListPluginReadOptionsSchema200Response,
    ],
  ] as const) {
    await assert.rejects(
      fetch(path, { method, responseSchemas: { 200: schema } }),
      { kind: "validation" },
    );
  }
  await assert.rejects(fetch(route + "options", { method: "POST" }), {
    kind: "validation",
  });
});
