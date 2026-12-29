import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createWorkspaceApi } from "../../../src/api";
import { createWorkspaceClients } from "../../../src/clients";
import { createMcpApi, type LocalMcpBridge } from "../../../src/_lib/mcp-api";
import {
  SetMcpToolEnabledSchemaBody,
  ListMcpToolsSchema200Response,
} from "@best/api-client/generated";
import { mcpToolIdSchema } from "@best/contracts";

const origin = "https://web.test";
const id = crypto.randomUUID();
const toolId = "mcp.t" + crypto.randomUUID().replaceAll("-", "") + "@1";
const connection = {
  connectionId: id,
  serviceId: crypto.randomUUID(),
  revision: 1,
  label: "换算",
  transport: "streamable-http",
  status: "available",
  enabled: true,
  hasCredential: false,
};
const tool = {
  connectionId: id,
  serviceId: connection.serviceId,
  revision: 1,
  name: "长度",
  transport: connection.transport,
  status: "available",
  effect: "read",
  description: "单位换算",
  id: toolId,
};
const revision = { expectedRevision: 1 };
const change = { ...revision, toolId, enabled: true };
const resource = "/connections/" + id;
const reply = (data: unknown) => ({
  code: 0,
  data,
  message: "ok",
  requestId: "fixture",
});

function setup(t: TestContext, local?: LocalMcpBridge) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL(origin) },
  });
  const { auth, query } = createWorkspaceClients();
  const login = new AbortController();
  const directory = new AbortController();
  const invalidate = t.mock.fn();
  const { management, chat } = createMcpApi(
    createWorkspaceApi(auth).api,
    login.signal,
    invalidate,
    local,
  );
  t.after(() => {
    login.abort();
    auth.dispose();
    query.clear();
    Reflect.deleteProperty(globalThis, "window");
  });
  return {
    auth,
    query,
    login,
    directory,
    invalidate,
    management,
    api: management.api,
    chat: chat(directory.signal),
  };
}

test("generated management and approval operations use the authenticated origin once, outside Query", async (t) => {
  const { auth, query, login, invalidate, management, api, chat } = setup(t);
  assert.equal("openLocalManager" in management, false);
  assert.equal("listLocalMcpTools" in chat, false);
  const cancel = new AbortController();
  const { signal } = cancel;
  const remote = {
    label: connection.label,
    endpoint: "https://example.test/mcp",
  };
  const decision = {
    approvalId: crypto.randomUUID(),
    callId: crypto.randomUUID(),
    phase: "invoke",
    decision: "deny",
  } as const;
  const discovery = {
    protocolVersion: "2025-11-25",
    connection,
    tools: { list: [tool] },
  };
  let result: unknown;
  const transport = t.mock.method(auth, "fetch", async () =>
    Response.json(reply(result)),
  );
  result = { list: [connection] };
  assert.deepEqual(await chat.listMcpConnections(signal), result);
  result = connection;
  await api.createMcpConnection(remote, signal);
  await api.replaceMcpConnection(id, { ...remote, ...revision }, signal);
  await api.replaceMcpCredential(id, { ...revision, credential: null }, signal);
  await api.setMcpConnectionEnabled(id, { ...revision, enabled: true }, signal);
  await api.setMcpToolEnabled(id, change, signal);
  result = discovery;
  assert.deepEqual(await api.discoverMcpTools(id, revision, signal), discovery);
  result = discovery.tools;
  assert.deepEqual(await chat.listMcpTools(id, signal), result);
  result = { list: [] };
  assert.deepEqual(await chat.listMcpApprovals(signal), result);
  result = null;
  assert.equal(await chat.decideMcpApproval(decision, signal), null);
  assert.equal(await api.deleteMcpConnection(id, revision, signal), null);
  assert.equal(invalidate.mock.callCount(), 7);
  assert.equal(query.getQueryCache().getAll().length, 0);
  assert.equal(query.getMutationCache().getAll().length, 0);
  const expected = [
    ["GET", "/connections"],
    ["POST", "/connections"],
    ["PUT", resource],
    ["PUT", resource + "/credential"],
    ["PATCH", resource + "/enabled"],
    ["PATCH", resource + "/tools"],
    ["POST", resource + "/discover"],
    ["GET", resource + "/tools"],
    ["GET", "/approvals"],
    ["POST", "/approvals/decision"],
    ["DELETE", resource + "?expectedRevision=1"],
  ];
  assert.equal(transport.mock.callCount(), expected.length);
  login.abort();
  for (const [index, call] of transport.mock.calls.entries()) {
    const [url, options] = call.arguments;
    const [method, path] = expected[index];
    assert.equal(String(url), origin + "/api/agent/mcp" + path);
    assert.equal(options?.method, method);
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.replay, false);
    assert.equal(options?.signal?.aborted, true);
    if (method === "GET" || method === "DELETE")
      assert.equal(options?.body, undefined);
    else
      assert.equal(
        new Headers(options?.headers).get("content-type"),
        "application/json",
      );
    if (path === "/approvals/decision")
      assert.deepEqual(JSON.parse(String(options?.body)), decision);
  }
});

test("Orval validates exactly the MCP tool id on both the wire and the PATCH input", () => {
  const prefix = toolId.split("@")[0];
  for (const [value, allowed] of [
    [toolId, true],
    [prefix + "@999999999", true],
    [prefix + "@0", false],
    [prefix + "@01", false],
    [prefix + "@1000000000", false],
    [toolId.toUpperCase(), false],
    ["skill.other@1", false],
    [prefix.slice(0, 17) + "5" + prefix.slice(18) + "@1", false],
  ] as const) {
    assert.equal(mcpToolIdSchema.safeParse(value).success, allowed);
    assert.equal(
      SetMcpToolEnabledSchemaBody.safeParse({ ...change, toolId: value })
        .success,
      allowed,
    );
    assert.equal(
      ListMcpToolsSchema200Response.safeParse(
        reply({ list: [{ ...tool, id: value }] }),
      ).success,
      allowed,
    );
  }
});

test("invalid paths, extra decision fields, foreign projections and revoked approvals fail closed", async (t) => {
  const { auth, invalidate, api, chat, directory } = setup(t);
  const { signal } = new AbortController();
  const transport = t.mock.method(auth, "fetch", async () =>
    Response.json(reply({ list: [{ ...tool, transport: "stdio" }] })),
  );
  await assert.rejects(api.listMcpTools("../approvals", signal));
  const invalid = {
    approvalId: crypto.randomUUID(),
    callId: crypto.randomUUID(),
    phase: "invoke",
    decision: "deny",
    extra: true,
  } as const;
  await assert.rejects(chat.decideMcpApproval(invalid, signal));
  assert.equal(transport.mock.callCount(), 0);
  await assert.rejects(chat.listMcpTools(id, signal));
  transport.mock.mockImplementation(async () =>
    Response.json({}, { status: 403 }),
  );
  await assert.rejects(chat.listMcpApprovals(signal), { status: 403 });
  assert.equal(invalidate.mock.callCount(), 1);
  directory.abort();
  await assert.rejects(chat.listMcpApprovals(signal), { name: "AbortError" });
  assert.equal(transport.mock.callCount(), 2);
});

test("native capabilities get no arguments and cannot publish a late result after logout", async (t) => {
  const opened = t.mock.fn(async () => {});
  const pending = Promise.withResolvers<[]>();
  const list = t.mock.fn(() => pending.promise);
  const { management, chat, login } = setup(t, {
    openLocalManager: opened,
    listLocalMcpTools: list,
  });
  await management.openLocalManager!();
  const result = chat.listLocalMcpTools!(new AbortController().signal);
  login.abort();
  pending.resolve([]);
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(opened.mock.calls[0].arguments, []);
  assert.deepEqual(list.mock.calls[0].arguments, []);
  await assert.rejects(management.openLocalManager!(), { name: "AbortError" });
  assert.equal(opened.mock.callCount(), 1);
});
