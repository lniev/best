import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceApi } from "../../../../src/api";
import { createWorkspaceClients } from "../../../../src/clients";
import { calendar, id } from "./chat-plugins.fixture";
import { chatApprovalApi } from "../../../../src/chat/_lib/chat-approval-api";

test("both generated approval routes check the original wire partition before Orval can strip fields", async (t) => {
  const window = { location: new URL("https://web.test") };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: window,
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const { auth } = createWorkspaceClients();
  const login = { status: "authenticated", user: { id: 1, username: "one" } };
  t.mock.method(auth, "getSnapshot", () => login);
  const { bound } = calendar();
  const { link, ...target } = bound;
  const entry = {
    ...target,
    revision: link.revision,
    toolId: link.toolId,
    source: { kind: "direct" },
    phase: "invoke",
    arguments: {},
    callId: id(),
    approvalId: id(),
    modelId: id(),
    assistantId: id(),
    conversationId: id(),
    modelName: "模型",
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  };
  let data: unknown;
  const calls: string[] = [];
  t.mock.method(
    auth,
    "fetch",
    async (url: string, init: RequestInit & { replay?: boolean }) => {
      calls.push(new URL(url).pathname);
      assert.equal(init.replay, false);
      assert.equal(init.cache, "no-store");
      return Response.json({ code: 0, message: "ok", requestId: "rid", data });
    },
  );
  const client = chatApprovalApi(createWorkspaceApi(auth));
  const signal = new AbortController().signal;
  const old = { list: [entry] };
  const modern = { ...old, protocolVersion: 2 };
  data = old;
  assert.deepEqual(await client.list(signal), old);
  await assert.rejects(client.listV2(signal));
  data = modern;
  await assert.rejects(client.list(signal));
  assert.deepEqual(await client.listV2(signal), modern);
  for (const invalid of [
    { ...entry, output: {} },
    { ...entry, phase: "release" },
    { ...entry, source: { kind: "direct", ref: "fake" } },
  ]) {
    data = { list: [invalid] };
    await assert.rejects(client.list(signal));
    data = { protocolVersion: 2, list: [invalid] };
    await assert.rejects(client.listV2(signal));
  }
  assert.equal(
    calls.filter((path) => path === "/api/agent/mcp/approvals").length,
    5,
  );
  assert.equal(
    calls.filter((path) => path === "/api/agent/mcp/v2/approvals").length,
    5,
  );
});
